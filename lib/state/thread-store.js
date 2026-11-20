import { constants as fsConstants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { botsDir, dryRunWatchDir, migrateBackupDir, sessionRegistryPath, takeoverStatePath, threadStorePaths, watchDir } from "../paths.js";
import { readJsonForUpdate, readJsonSafe, withFileLock, writeJsonAtomic } from "../json-store.js";
import { normalizePathNative } from "../worktree/paths.js";
import { DEFAULT_BACKEND, recordBackend } from "../backend/default.js";
import { sameThreadId, isBareThreadId, ownThreadId } from "../thread-id-forms.js";
import { clearTakeovers, readTakeovers, updateTakeover } from "./takeover-store.js";
import { isRecord, updateSessions } from "./session-registry.js";

/**
 * The thread store: every thread and CLI session a bot started, one record each, on every backend. Two files in
 * the data folder (lib/paths.js threadStorePaths):
 * - `threads.active.json`: the Active threads, the ones the watcher looks after;
 * - `threads.settled.json`: the Settled ones (done: settled, or a CLI session archived, with nothing left for the
 *   watcher to do), kept for good so a bot can reuse them; the watcher keeps but never polls them.
 * Each is `{ "version": 1, "sequence": <n>, "threads": { "<threadId>": <record> } }`; the active file also lists
 * the migrations that filled the store (`migrations`).
 *
 * A record: `threadId`, `bot` (agent ID), `backend`, `title`, `projectId`, `projectTitle`, `instanceId`, `model`,
 * `workspace`, `worktreePath`, `branch`, `prUrls`, `pauseAt` (launch --pause-at), `group` (its wake group, launch
 * --group or `group`), `keepOpen` (`true` while the bot keeps it open: `keep-open`, launch or send --keep-open; the
 * watcher unsettles it after its backend settles it, setKeepOpen) with `keepOpenAt` (when `keep-open` or send set it),
 * `forkedFrom`, `sessionId` (a CLI
 * session's own id), `createdAt`, `updatedAt` and `rev`; a Settled one also `settledAt` and the watcher's last wake
 * record for it (`wakeRecord`, without its payload), so it isn't woken again for that state when it comes back, and, for
 * a thread the backend had already deleted or archived when it was settled, `settledNote` (`DELETED_NOTE`,
 * `ARCHIVED_NOTE`), `reopenedAt` once the bot reopens it (markReopened), and `botSettledAt` when the bot settled it itself
 * (markSettledByBot); any record also `botStoppedAt` once the bot ran `stop` on it (markStoppedByBot).
 *
 * Every change holds `threads.store.lock` and reads both files fresh, so the CLI and the watcher can change it at
 * the same time without losing an update. Each file is replaced whole by a durable atomic write. A thread that
 * moves is written to the file it moves into first, then dropped from the other, so a crash in between leaves it in
 * both, never in neither; readers keep the copy with the higher `rev` (every change gets the next `sequence`), and
 * the next change drops the other. Nothing is deleted.
 *
 * Reads take no lock: the parse of each file is kept until the file changes (its inode, mtime and size), with an
 * index (by bot, backend, branch, PR, id prefix and the words of the title) built once per change.
 *
 * Every command (but `hook`) and the watcher's start call ensureThreadStore first, which moves what older versions
 * kept in their own files into the store (migrateLegacyThreads; nothing else reads those files), then runs the
 * store's other one-time migrations (clearSettledTakeovers, queueSettledCodexArchives,
 * queueSettledClaudeRemoteControlOff), each recorded by name in
 * `migrations`. Reading the store
 * never migrates (nor writes anything).
 */

export const THREAD_STATES = Object.freeze(["active", "settled"]);
/** `settledNote` of a thread its backend had already deleted when it was settled (lib/sessions/thread-actions.js). */
export const DELETED_NOTE = "deleted in the backend before it was settled";
/** `settledNote` of a thread its backend had already archived when it was settled (lib/sessions/thread-actions.js). */
export const ARCHIVED_NOTE = "archived in the backend before it was settled";
const VERSION = 1;
const TEXT_MAX = 300;
const PR_MAX = 20;

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
const str = (v, max = TEXT_MAX) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

function storeFiles(deps = {}) {
  return threadStorePaths(deps.dir ?? botsDir());
}

/**
 * One file as `{ sequence, threads, migrations, damaged }`; a missing one is empty. `threads` holds the well-formed
 * records; `damaged` the entries a hand edit broke, which no reader sees and every writer writes back as they were.
 */
function shapeFile(data) {
  const d = obj(data) ?? {};
  const threads = {};
  const damaged = {};
  for (const [id, rec] of Object.entries(obj(d.threads) ?? {})) {
    if (isStoreRecord(rec) && rec.threadId === id) threads[id] = rec;
    else damaged[id] = rec;
  }
  const sequence = Number.isInteger(d.sequence) && d.sequence >= 0 ? d.sequence : 0;
  const migrations = Array.isArray(d.migrations) ? d.migrations.filter(obj) : [];
  return { sequence, threads, migrations, damaged };
}

/** A well-formed record (one a hand edit broke is left out by every reader, and kept by every writer). */
export function isStoreRecord(rec) {
  return Boolean(obj(rec)) && typeof rec.threadId === "string" && rec.threadId !== "" && typeof rec.bot === "string" && rec.bot !== "" && typeof rec.backend === "string";
}

const revOf = (rec) => (Number.isInteger(rec?.rev) ? rec.rev : 0);

/**
 * Which copy of a thread found in both files stands (a move cut short by a crash): the higher `rev`; on a tie the
 * Settled one (a move out writes it first).
 */
function winner(activeRec, settledRec) {
  return revOf(activeRec) > revOf(settledRec) ? "active" : "settled";
}

/** file -> { id, data }: the last parse of each store file while it is the same file. */
const parsed = new Map();
/** active file -> the index built from the last pair of parses. */
const views = new Map();

function fileIdentity(file) {
  try {
    const st = statSync(file);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

function readCached(file) {
  const id = fileIdentity(file);
  const kept = parsed.get(file);
  if (id !== null && kept?.id === id) return kept;
  const entry = { id, data: shapeFile(readJsonSafe(file)) };
  if (id !== null) parsed.set(file, entry);
  else parsed.delete(file);
  return entry;
}

/**
 * The whole store as one view (lockless, cached until a file changes): `byId` (threadId -> { rec, state }),
 * `sequence`, `migrations` and the lazily built `index`. Treat it as read-only. `deps.cache === false` reads the
 * files without keeping them (what the long-running watcher does, so it holds no copy of every record).
 */
function view(deps = {}) {
  const files = storeFiles(deps);
  if (deps.cache === false) return buildView(shapeFile(readJsonSafe(files.active)), shapeFile(readJsonSafe(files.settled)));
  const a = readCached(files.active);
  const s = readCached(files.settled);
  const kept = views.get(files.active);
  if (kept && kept.a === a && kept.s === s) return kept.view;
  const v = buildView(a.data, s.data);
  views.set(files.active, { a, s, view: v });
  return v;
}

function buildView(a, s) {
  const byId = new Map();
  for (const rec of Object.values(s.threads)) byId.set(rec.threadId, { rec, state: "settled" });
  for (const rec of Object.values(a.threads)) {
    const other = byId.get(rec.threadId);
    if (!other || winner(rec, other.rec) === "active") byId.set(rec.threadId, { rec, state: "active" });
  }
  return { byId, sequence: Math.max(a.sequence, s.sequence), migrations: a.migrations, index: null };
}

/** A record as readers get it: a copy, with its `state` (its `rev` and the watcher's wake record left out; settledSection has that). */
const publicRecord = ({ rec, state }) => {
  const { wakeRecord: _w, rev: _r, ...out } = rec;
  return { ...out, state };
};

/** The number in a pull request link (`…/pull/17` -> "17"), or null. */
function prNumber(url) {
  const m = /\/pull(?:s)?\/(\d+)(?:[/?#].*)?$/i.exec(String(url));
  return m ? m[1] : null;
}

const words = (text) => String(text ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The id forms a typed prefix may start: the whole id, and its last part after `:` (a T3 id's own UUID). */
function idKeys(threadId) {
  const id = threadId.toLowerCase();
  const tail = id.slice(id.lastIndexOf(":") + 1);
  return tail && tail !== id ? [id, tail] : [id];
}

function push(map, key, entry) {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(entry);
  else map.set(key, [entry]);
}

/** The search index of a view, built on first use. */
function indexOf(v) {
  if (v.index) return v.index;
  const byBot = new Map();
  const byBackend = new Map();
  const byBranch = new Map();
  const byPr = new Map();
  const byWord = new Map();
  const ids = [];
  const text = new Map();
  for (const entry of v.byId.values()) {
    const { rec } = entry;
    push(byBot, rec.bot.toLowerCase(), entry);
    push(byBackend, rec.backend, entry);
    if (typeof rec.branch === "string") push(byBranch, rec.branch.toLowerCase(), entry);
    for (const url of Array.isArray(rec.prUrls) ? rec.prUrls : []) {
      push(byPr, String(url).toLowerCase(), entry);
      const n = prNumber(url);
      if (n) push(byPr, n, entry);
    }
    for (const w of new Set(words(rec.title))) push(byWord, w, entry);
    for (const k of idKeys(rec.threadId)) ids.push([k, entry]);
    text.set(
      entry,
      [rec.threadId, rec.title, rec.bot, rec.backend, rec.branch, rec.projectTitle, rec.worktreePath, rec.sessionId, ...(Array.isArray(rec.prUrls) ? rec.prUrls : [])]
        .filter((x) => typeof x === "string")
        .join("\n")
        .toLowerCase(),
    );
  }
  ids.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  v.index = { byBot, byBackend, byBranch, byPr, byWord, ids, text };
  return v.index;
}

/** Entries whose id (or its last `:` part) starts with `prefix`: a binary search of the sorted ids. */
function byIdPrefix(index, prefix) {
  const want = prefix.toLowerCase();
  let lo = 0;
  let hi = index.ids.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (index.ids[mid][0] < want) lo = mid + 1;
    else hi = mid;
  }
  const out = new Set();
  for (let i = lo; i < index.ids.length && index.ids[i][0].startsWith(want); i++) out.add(index.ids[i][1]);
  return out;
}

/** The entries for one PR filter: a link (that PR only), or `#17` / `17` (every PR with that number). */
function byPr(index, pr) {
  const key = String(pr).trim().toLowerCase().replace(/^#/, "");
  return new Set(index.byPr.get(key) ?? []);
}

const intersect = (a, b) => (a === null ? b : new Set([...a].filter((x) => b.has(x))));

/**
 * The threads matching every filter given, oldest first (`newestFirst`: newest first), as copies with their
 * `state`. Every filter is optional:
 * - `state`: "active" or "settled" (left out or "all": both);
 * - `bot` (case-insensitive), `backend`, `branch` (case-insensitive, exact);
 * - `pr`: a pull request link, or its number (`17`, `#17`);
 * - `idPrefix`: the start of the thread id, or of its last `:` part (a T3 id's own UUID);
 * - `title`: every word in it starts a word of the title;
 * - `text` (or `q`): every word in it is found in the id, title, bot, backend, branch, project, worktree, session
 *   id or a PR link;
 * - `limit`: at most that many.
 * Used by every command that needs a bot's threads, the watcher, `store` and the setup page.
 */
export function listThreads(filter = {}, deps = {}) {
  const v = view(deps);
  const f = filter ?? {};
  const state = f.state === "active" || f.state === "settled" ? f.state : null;
  let set = null;
  const narrow = (entries) => {
    set = intersect(set, entries instanceof Set ? entries : new Set(entries ?? []));
  };
  const needsIndex = f.bot || f.backend || f.branch || f.pr || f.idPrefix || f.title || f.text || f.q;
  const index = needsIndex ? indexOf(v) : null;
  if (typeof f.bot === "string" && f.bot) narrow(index.byBot.get(f.bot.toLowerCase()));
  if (typeof f.backend === "string" && f.backend) narrow(index.byBackend.get(f.backend.toLowerCase()));
  if (typeof f.branch === "string" && f.branch) narrow(index.byBranch.get(f.branch.trim().toLowerCase()));
  if ((typeof f.pr === "string" && f.pr.trim()) || Number.isInteger(f.pr)) narrow(byPr(index, f.pr));
  if (typeof f.idPrefix === "string" && f.idPrefix.trim()) narrow(byIdPrefix(index, f.idPrefix.trim()));
  if (typeof f.title === "string" && f.title.trim()) {
    for (const w of words(f.title)) {
      const hits = new Set();
      for (const [word, entries] of index.byWord) if (word.startsWith(w)) for (const e of entries) hits.add(e);
      narrow(hits);
    }
  }
  let entries = set === null ? [...v.byId.values()] : [...set];
  const text = typeof f.text === "string" ? f.text : typeof f.q === "string" ? f.q : "";
  const terms = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length) entries = entries.filter((e) => terms.every((t) => index.text.get(e).includes(t)));
  if (state) entries = entries.filter((e) => e.state === state);
  entries.sort((x, y) => String(x.rec.createdAt ?? "").localeCompare(String(y.rec.createdAt ?? "")) || x.rec.threadId.localeCompare(y.rec.threadId));
  if (f.newestFirst) entries.reverse();
  const limit = Number.isInteger(f.limit) && f.limit > 0 ? f.limit : null;
  return (limit ? entries.slice(0, limit) : entries).map(publicRecord);
}


/** One thread (a copy, with its `state`), or null. */
export function getThread(threadId, deps = {}) {
  if (typeof threadId !== "string" || !threadId) return null;
  const entry = view(deps).byId.get(threadId);
  return entry ? publicRecord(entry) : null;
}

/** The bot's threads, oldest first, both states (what the bot's commands may act on without --any-thread). */
export function botThreads(botId, deps = {}) {
  return typeof botId === "string" && botId ? listThreads({ bot: botId }, deps) : [];
}

/** active file -> { ids, tracked }: trackedThreads' last answer and the files' identities it was built from. */
const trackedKept = new Map();

/**
 * Every thread for the watcher, both states: `{ bot, threadId, backend, settled, settledAt?, pauseAt?, group?, keepOpen?, keepOpenAt? }`. The same array (do
 * not change it) until a store file changes, so a pass costs two `stat`s when nothing moved; only this short list is
 * kept, not the records.
 */
export function trackedThreads(deps = {}) {
  const files = storeFiles(deps);
  const ids = `${fileIdentity(files.active)}|${fileIdentity(files.settled)}`;
  const kept = trackedKept.get(files.active);
  if (kept?.ids === ids) return kept.tracked;
  const tracked = [...view({ ...deps, cache: false }).byId.values()].map(({ rec, state }) => ({
    bot: rec.bot,
    threadId: rec.threadId,
    backend: rec.backend,
    settled: state === "settled",
    ...(state === "settled" && typeof rec.settledAt === "string" ? { settledAt: rec.settledAt } : {}),
    ...(typeof rec.reopenedAt === "string" ? { reopenedAt: rec.reopenedAt } : {}),
    ...(typeof rec.botSettledAt === "string" ? { botSettledAt: rec.botSettledAt } : {}),
    ...(typeof rec.botStoppedAt === "string" ? { botStoppedAt: rec.botStoppedAt } : {}),
    ...(Object.hasOwn(rec, "pauseAt") ? { pauseAt: rec.pauseAt } : {}),
    ...(typeof rec.group === "string" && rec.group ? { group: rec.group } : {}),
    ...(rec.keepOpen === true ? { keepOpen: true, ...(typeof rec.keepOpenAt === "string" ? { keepOpenAt: rec.keepOpenAt } : {}) } : {}),
  }));
  trackedKept.set(files.active, { ids, tracked });
  return tracked;
}

/**
 * One backend's Settled threads as the watcher's Settled section (lib/watcher/core/retire.js):
 * `{ threads: { "<threadId>": { bot, settledAt, record? } } }`, a fresh copy the watcher may change.
 */
export function settledSection(backend = DEFAULT_BACKEND, deps = {}) {
  const threads = {};
  for (const { rec, state } of view({ ...deps, cache: false }).byId.values()) {
    if (state !== "settled" || rec.backend !== backend) continue;
    threads[rec.threadId] = { bot: rec.bot, settledAt: rec.settledAt ?? null, ...(obj(rec.wakeRecord) ? { record: structuredClone(rec.wakeRecord) } : {}) };
  }
  return { threads };
}

/**
 * How many threads the store holds: `total`, `active`, `settled`, and the same per backend (`byBackend`) and per
 * bot (`byBot`, each with its own `byBackend`); plus the files, the last `sequence` and the `migrations` that
 * filled it.
 */
export function storeSummary(deps = {}) {
  const v = view(deps);
  const blank = () => ({ active: 0, settled: 0 });
  const out = { total: 0, active: 0, settled: 0, byBackend: {}, byBot: {} };
  for (const { rec, state } of v.byId.values()) {
    out.total++;
    out[state]++;
    (out.byBackend[rec.backend] ??= blank())[state]++;
    const bot = (out.byBot[rec.bot] ??= { ...blank(), byBackend: {} });
    bot[state]++;
    (bot.byBackend[rec.backend] ??= blank())[state]++;
  }
  const files = storeFiles(deps);
  return { ...out, sequence: v.sequence, files: { active: files.active, settled: files.settled }, migrations: v.migrations };
}

// ---- Changes ----

/** The fields a caller may set on a record (anything else a legacy record had is kept as it was). */
const FIELDS = ["title", "projectId", "projectTitle", "instanceId", "model", "workspace", "worktreePath", "branch", "prUrls", "pauseAt", "group", "keepOpen", "forkedFrom", "sessionId", "createdAt"];

function cleanField(key, value) {
  if (value === undefined) return undefined;
  if (key === "pauseAt") return value;
  // Only ever set this way (launch --keep-open); it is taken off with setKeepOpen, which drops the field.
  if (key === "keepOpen") return value === true ? true : undefined;
  // A wake group's name (lib/wake/group.js parseGroupName checks it before it gets here); null leaves the group.
  if (key === "group") return typeof value === "string" && value ? value : null;
  if (key === "prUrls") {
    const urls = Array.isArray(value) ? value.map((u) => str(u, 500)).filter(Boolean) : [];
    return [...new Set(urls)].slice(-PR_MAX);
  }
  if (key === "worktreePath") return value ? normalizePathNative(value) : null;
  if (value === null) return null;
  return typeof value === "string" ? value.slice(0, key === "title" ? 1000 : 500) : value;
}

/** The fields of `spec` to set, cleaned; undefined ones left out. */
function fieldsOf(spec) {
  const out = {};
  for (const key of FIELDS) {
    if (!Object.hasOwn(spec, key)) continue;
    const v = cleanField(key, spec[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/**
 * A store file about to be rewritten (the lock held): missing or empty is a new one. One that is not valid JSON, or
 * not shaped as a store file (not an object, or `threads` not an object), throws: rewriting it would wipe every
 * record in it.
 */
function readStoreForUpdate(file) {
  const data = readJsonForUpdate(file, () => null);
  if (data === null) {
    // readJsonForUpdate reads a file holding JSON that is not an object as empty: such a file is refused here.
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
    if (text.trim() !== "") throw new Error(`${path.basename(file)} is not a thread store file; fix or move it: ${file}`);
    return {};
  }
  if (Object.hasOwn(data, "threads") && !obj(data.threads)) throw new Error(`${path.basename(file)} is not a thread store file; fix or move it: ${file}`);
  return data;
}

/**
 * A transaction over both files, read fresh with the lock held: `get(id)`, `put(rec, state)`. A thread found in
 * both (a crash mid-move) keeps the winning copy and the other is dropped on commit.
 */
function openTx(files) {
  const a = shapeFile(readStoreForUpdate(files.active));
  const s = shapeFile(readStoreForUpdate(files.settled));
  const maps = { active: a.threads, settled: s.threads };
  const dirty = { active: false, settled: false };
  /** threads that moved out of a file in this transaction (it is written after the one they moved into) */
  const leaving = { active: new Set(), settled: new Set() };
  /** the files a duplicate record was dropped from in this transaction (written after the file that holds what replaces it) */
  const dropped = new Set();
  for (const id of Object.keys(maps.active)) {
    if (!Object.hasOwn(maps.settled, id)) continue;
    const loser = winner(maps.active[id], maps.settled[id]) === "active" ? "settled" : "active";
    delete maps[loser][id];
    dirty[loser] = true;
  }
  let sequence = Math.max(a.sequence, s.sequence);
  return {
    migrations: a.migrations,
    get(id) {
      if (Object.hasOwn(maps.active, id)) return { rec: maps.active[id], state: "active" };
      if (Object.hasOwn(maps.settled, id)) return { rec: maps.settled[id], state: "settled" };
      return null;
    },
    /** Store `rec` (stamped with the next rev) in `state`, moving it out of the other file if it was there. */
    put(rec, state, nowIso) {
      const other = state === "active" ? "settled" : "active";
      rec.rev = ++sequence;
      rec.updatedAt = nowIso;
      if (Object.hasOwn(maps[other], rec.threadId)) {
        delete maps[other][rec.threadId];
        dirty[other] = true;
        leaving[other].add(rec.threadId);
      }
      maps[state][rec.threadId] = rec;
      dirty[state] = true;
    },
    /**
     * Remove a duplicate record (its thread stays, under another record that this transaction writes). Not a move:
     * the commit order only matters for a thread that is in one file or the other.
     */
    drop(id) {
      for (const state of ["active", "settled"]) {
        if (!Object.hasOwn(maps[state], id)) continue;
        delete maps[state][id];
        dirty[state] = true;
        dropped.add(state);
      }
    },
    /** The record of `id`'s other form (a T3 thread is held under one id form only), or null when there is none or more than one. */
    twinOf(id) {
      const found = [];
      for (const state of ["active", "settled"]) for (const rec of Object.values(maps[state])) if (rec.threadId !== id && recordBackend(rec) === "t3" && sameThreadId(rec.threadId, id)) found.push({ rec, state });
      // Several (a bare id under two projects' records): no guess at which thread it is.
      return found.length === 1 ? found[0] : null;
    },
    all: () => [...Object.values(maps.active).map((rec) => ({ rec, state: "active" })), ...Object.values(maps.settled).map((rec) => ({ rec, state: "settled" }))],
    /** Write what changed: each file a thread moved into before the one it left (see the module comment). */
    commit({ migrations } = {}) {
      if (migrations) dirty.active = true;
      // A damaged entry is written back as it was (nothing is ever dropped), unless a record of that id replaced it.
      const kept = { active: a.damaged, settled: s.damaged };
      const body = (state, extra = {}) => ({ version: VERSION, sequence, threads: { ...kept[state], ...maps[state] }, ...extra });
      const write = (state, data) => {
        mkdirSync(path.dirname(files[state]), { recursive: true });
        writeJsonAtomic(files[state], data, { pretty: true, durable: true });
      };
      const activeBody = () => body("active", { migrations: migrations ?? a.migrations });
      if (!dirty.active && !dirty.settled) return;
      // Every change moves threads one way only (settleThreads, unsettleThreads); both ways would leave no safe order.
      if (leaving.active.size && leaving.settled.size) throw new Error("A thread store change may move threads one way only");
      // A thread that moved: the file it moved into first. A duplicate dropped from one file with nothing moving: the
      // other file, which holds the record the duplicate was merged into, first (a crash between must not lose what only
      // the duplicate held).
      let first = "settled";
      if (leaving.settled.size) first = "active";
      else if (!leaving.active.size && dropped.size === 1) first = dropped.has("active") ? "settled" : "active";
      const second = first === "active" ? "settled" : "active";
      if (dirty[first]) write(first, first === "active" ? activeBody() : body(first));
      if (dirty[second]) write(second, second === "active" ? activeBody() : body(second));
    },
  };
}

/** Run `fn(tx, nowIso)` with the store's lock held, then write what changed. Returns what `fn` returned. */
function change(fn, deps = {}) {
  const files = storeFiles(deps);
  const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
  return withFileLock(
    files.lock,
    () => {
      const tx = openTx(files);
      const result = fn(tx, nowIso);
      tx.commit();
      return result;
    },
    deps,
  );
}

/**
 * Add a thread a bot started (launch, fork, a CLI session), Active; or, when the store has it already (under the id
 * given or, for a T3 thread, the other form of it: lib/thread-id-forms.js), set the fields given (its id, state, bot
 * and backend stay). `bot`, `threadId` and `backend` are required.
 * @returns {object} the stored record, with its `state`
 */
export function upsertThread(spec, deps = {}) {
  const threadId = str(spec?.threadId, 400);
  const bot = str(spec?.bot, 100);
  if (!threadId) throw new Error("A thread record needs its threadId");
  if (!bot) throw new Error("A thread record needs the bot that started it");
  const backend = recordBackend(spec);
  return change((tx, nowIso) => {
    // One record per thread: a thread the store has under the other form of its id (`<uuid>` / `thread:project:<project>:<uuid>`)
    // is updated, under the id it has, never added again.
    const found = tx.get(threadId) ?? (backend === "t3" ? tx.twinOf(threadId) : null);
    const fields = fieldsOf(spec);
    if (found) {
      // Its first record's creation time stands (a launch that resumed it records it again).
      const { createdAt: _created, ...rest } = fields;
      const next = { ...found.rec, ...rest };
      if (JSON.stringify(next) === JSON.stringify(found.rec)) return publicRecord(found);
      tx.put(next, found.state, nowIso);
      return publicRecord({ rec: next, state: found.state });
    }
    const rec = { threadId, bot, backend, title: null, ...fields, createdAt: fields.createdAt ?? nowIso };
    tx.put(rec, "active", nowIso);
    return publicRecord({ rec, state: "active" });
  }, deps);
}

/**
 * Set fields of a thread the store has (`title` after a rename; `branch` and `prUrls` a wake found); nothing is
 * written when they already are so, or when the store doesn't have it.
 * @returns {object | null} the record, with its `state`
 */
export function patchThread(threadId, patch, deps = {}) {
  const fields = fieldsOf(patch ?? {});
  const known = getThread(threadId, deps);
  if (!known) return null;
  if (Object.entries(fields).every(([k, v]) => JSON.stringify(known[k]) === JSON.stringify(v))) return known;
  return change((tx, nowIso) => {
    const found = tx.get(threadId);
    if (!found) return null;
    const next = { ...found.rec, ...fields };
    if (JSON.stringify(next) === JSON.stringify(found.rec)) return publicRecord(found);
    tx.put(next, found.state, nowIso);
    return publicRecord({ rec: next, state: found.state });
  }, deps);
}

/**
 * Move threads to Settled (the watcher, once nothing is left to do for them), each with when (`settledAt`) and the
 * watcher's last wake record (`wakeRecord`); a thread already Settled gets the ones given. Threads the store
 * doesn't have are skipped.
 * `note` is kept as `settledNote` (the setup page shows it; unsettling drops it).
 * @param {{ threadId: string, settledAt?: string, wakeRecord?: object | null, note?: string }[]} entries
 * @returns {number} how many changed
 */
export function settleThreads(entries, deps = {}) {
  const list = (Array.isArray(entries) ? entries : []).filter((e) => typeof e?.threadId === "string");
  if (!list.length) return 0;
  return change((tx, nowIso) => {
    let n = 0;
    for (const { threadId, settledAt, wakeRecord, note } of list) {
      const found = tx.get(threadId);
      if (!found) continue;
      const next = { ...found.rec, settledAt: settledAt ?? found.rec.settledAt ?? nowIso };
      if (str(note)) next.settledNote = str(note);
      if (wakeRecord !== undefined) {
        if (obj(wakeRecord)) next.wakeRecord = wakeRecord;
        else delete next.wakeRecord;
      }
      if (found.state === "settled" && JSON.stringify(next) === JSON.stringify(found.rec)) continue;
      tx.put(next, "settled", nowIso);
      n++;
    }
    return n;
  }, deps);
}

/**
 * Move threads back to Active (reused: unsettled, or a stopped CLI session sent into again). Their `settledAt` and
 * `wakeRecord` go; the watcher puts that record back in its own state first.
 * @returns {number} how many moved
 */
export function unsettleThreads(threadIds, deps = {}) {
  const ids = (Array.isArray(threadIds) ? threadIds : []).filter((id) => typeof id === "string");
  if (!ids.length) return 0;
  return change((tx, nowIso) => {
    let n = 0;
    for (const id of ids) {
      const found = tx.get(id);
      if (!found || found.state !== "settled") continue;
      const { settledAt: _s, wakeRecord: _w, settledNote: _n, reopenedAt: _r, botSettledAt: _b, botStoppedAt: _t, ...next } = found.rec;
      tx.put(next, "active", nowIso);
      n++;
    }
    return n;
  }, deps);
}

/**
 * The bot itself is (re)opening these threads (a `send` into one, `unsettle`, `unarchive`): `reopenedAt` is set to now,
 * Active or Settled, so the watcher tracks a settled one again once its backend shows it unsettled
 * (lib/watcher/core/retire.js). It counts only when it is newer than the thread's settle: a settled thread the backend
 * shows unsettled with no such mark was reopened by the user (typing in it), and stays settled and quiet, with no wake
 * of any kind. Marking an Active thread too covers a send racing the watcher's move of a thread just settled in its
 * backend. The mark goes when the thread moves back to Active (unsettleThreads). The bot's own settle and stop marks
 * (`botSettledAt`, markSettledByBot; `botStoppedAt`, markStoppedByBot) go now: that settle or stop no longer stands.
 * @returns {number} how many were marked
 */
export function markReopened(threadIds, deps = {}) {
  const ids = (Array.isArray(threadIds) ? threadIds : [threadIds]).filter((id) => typeof id === "string");
  if (!ids.length) return 0;
  return change((tx, nowIso) => {
    let n = 0;
    for (const id of ids) {
      const found = tx.get(id);
      if (!found) continue;
      const { botSettledAt: _b, botStoppedAt: _t, ...rec } = found.rec;
      tx.put({ ...rec, reopenedAt: nowIso }, found.state, nowIso);
      n++;
    }
    return n;
  }, deps);
}

/**
 * The bot itself settled these threads (`settle`, not a settle on its behalf by `merge`): `botSettledAt` is set to now, Active
 * or Settled, so the watcher sends no final wake for a turn that had ended by then (lib/watcher/core/finals.js): the bot
 * settled with that end in view. The mark goes when the bot reopens the thread (markReopened: `send`, `unsettle`,
 * `unarchive`) and when the thread moves back to Active (unsettleThreads). `value`: `true` marks it now, `false` takes
 * it off, an ISO time puts that mark back (a settle that failed restores what was there).
 * @returns {number} how many were marked
 */
export function markSettledByBot(threadIds, deps = {}, value = true) {
  const ids = (Array.isArray(threadIds) ? threadIds : [threadIds]).filter((id) => typeof id === "string");
  if (!ids.length) return 0;
  return change((tx, nowIso) => {
    let n = 0;
    for (const id of ids) {
      const found = tx.get(id);
      if (!found) continue;
      const { botSettledAt: _b, ...rec } = found.rec;
      const at = value === true ? nowIso : typeof value === "string" ? value : null;
      tx.put(at ? { ...rec, botSettledAt: at } : rec, found.state, nowIso);
      n++;
    }
    return n;
  }, deps);
}

/**
 * The bot ran `stop` on this thread: `botStoppedAt` is set to now. A failed, stalled or interrupted wake for a run that
 * started before it says the thread was stopped on purpose instead of suggesting a retry (lib/watcher/core/wake-blocks.js
 * stoppedOnPurpose). The mark goes when the bot reopens the thread (markReopened) and when it moves back to Active.
 * @returns {boolean} whether the store has the thread
 */
export function markStoppedByBot(threadId, deps = {}) {
  if (typeof threadId !== "string" || !threadId) return false;
  return change((tx, nowIso) => {
    const found = tx.get(threadId);
    if (!found) return false;
    tx.put({ ...found.rec, botStoppedAt: nowIso }, found.state, nowIso);
    return true;
  }, deps);
}

/**
 * Put the keep-open mark on a thread the store has (`on`), or take it off: while it is on, the watcher unsettles the
 * thread right after its backend settles it (T3 does when its PR merges), once its final wake is decided
 * (lib/watcher/core/keep-open.js). Nothing is written when it already is so.
 * @returns {{ record: object, changed: boolean } | null} null when the store doesn't have the thread
 */
export function setKeepOpen(threadId, on, deps = {}) {
  if (typeof threadId !== "string" || !threadId) return null;
  return change((tx, nowIso) => {
    const found = tx.get(threadId);
    if (!found) return null;
    if ((found.rec.keepOpen === true) === Boolean(on)) return { record: publicRecord(found), changed: false };
    const { keepOpen: _k, keepOpenAt: _a, ...rest } = found.rec;
    // When it was marked: a settle from before that is not undone (it was the thread being settled, not kept open).
    const next = on ? { ...rest, keepOpen: true, keepOpenAt: nowIso } : rest;
    tx.put(next, found.state, nowIso);
    return { record: publicRecord({ rec: next, state: found.state }), changed: true };
  }, deps);
}


/** Give every record of the bot `lower` (case-insensitive) the bot `id` (`bot migrate`). Returns how many. */
export function renameStoreBot(lower, id, deps = {}) {
  return change((tx, nowIso) => {
    let n = 0;
    for (const { rec, state } of tx.all()) {
      if (rec.bot.toLowerCase() !== lower || rec.bot === id) continue;
      const next = { ...rec, bot: id };
      // The watcher's last wake record names the bot too (it goes back into its state when the thread comes back).
      if (obj(rec.wakeRecord) && typeof rec.wakeRecord.bot === "string" && rec.wakeRecord.bot.toLowerCase() === lower) next.wakeRecord = { ...rec.wakeRecord, bot: id };
      tx.put(next, state, nowIso);
      n++;
    }
    return n;
  }, deps);
}

// ---- Migration from the files older versions kept ----

/** Store files (by their active file) this process has already looked for legacy files for. */
const ensured = new Set();

function listDir(dir) {
  try {
    return existsSync(dir) ? readdirSync(dir) : [];
  } catch {
    return [];
  }
}

const SETTLED_RE = /^settled(?:\.([a-z][a-z0-9-]{0,39}))?\.json$/;

/**
 * The files older versions kept threads in: each bot's thread log (`<bot>.threads.json` in the data folder), and
 * the watcher's Settled sections (`settled.json`, `settled.<backend>.json`) in the data folder, a separate watcher's
 * (GROKBOT_DISPATCHER_WATCH_DIR) and the dry run's. Only the real watcher's sections (the data folder's) say what is
 * Settled; the others are moved out of the way with the rest, as a dry run or separate watcher keeps its moves to
 * itself.
 */
function legacyFiles(deps = {}) {
  const dataDir = deps.dir ?? botsDir();
  const logs = listDir(dataDir)
    .filter((f) => f.endsWith(".threads.json") && f.length > ".threads.json".length)
    .sort()
    .map((f) => ({ file: path.join(dataDir, f), bot: f.slice(0, -".threads.json".length) }));
  const settled = [];
  const dirs = deps.dir
    ? [{ dir: dataDir, real: true }, { dir: path.join(dataDir, "watch-dry-run"), real: false }]
    : [{ dir: dataDir, real: true }, { dir: watchDir(), real: false }, { dir: dryRunWatchDir(), real: false }];
  const seen = new Set();
  for (const { dir, real } of dirs) {
    const key = path.resolve(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const f of listDir(dir).sort()) {
      const m = SETTLED_RE.exec(f);
      if (m) settled.push({ file: path.join(dir, f), backend: m[1] ?? DEFAULT_BACKEND, real });
    }
  }
  return { logs, settled };
}

/** The CLI sessions registry's records (it is only read here). */
function registrySessions(deps = {}) {
  return obj(readJsonSafe(deps.dir ? path.join(deps.dir, "cli-sessions.json") : sessionRegistryPath(), () => null)?.sessions) ?? {};
}

/**
 * No store yet, no old thread file, but CLI sessions in the registry (their thread logs gone): they are moved in
 * too, once (the store's files exist after).
 */
function registryOnly(deps = {}) {
  const files = storeFiles(deps);
  return !existsSync(files.active) && !existsSync(files.settled) && Object.keys(registrySessions(deps)).length > 0;
}

/** Hold every file's lock (sorted, so two holders can't wait on each other) while `fn` runs. */
function withFileLocks(files, fn, deps) {
  const sorted = [...new Set(files)].sort();
  const take = (i) => (i === sorted.length ? fn() : withFileLock(sorted[i], () => take(i + 1), deps));
  return take(0);
}

/**
 * Copy `file` into the backup folder `dir`: under its own name, or with its folder's name in front when that is taken,
 * then a number. Never over another copy (the copy fails instead, and the migration with it).
 */
function backupInto(dir, file) {
  const name = path.basename(file);
  const folder = path.basename(path.dirname(file));
  let dest = path.join(dir, name);
  for (let n = 1; existsSync(dest); n++) dest = path.join(dir, n === 1 ? `${folder}-${name}` : `${folder}-${n}-${name}`);
  copyFileSync(file, dest, fsConstants.COPYFILE_EXCL);
}

/**
 * Make sure the store is in use: on the first call in a process (per store), move what the older files hold into
 * it (migrateLegacyThreads). Cheap afterwards. The CLI (bin/grokbot-dispatcher.mjs) and the watcher (runtime.js)
 * call it before anything else; the store's readers and writers don't.
 * @returns {object | null} what a migration moved (null: nothing to move)
 */
export function ensureThreadStore(deps = {}) {
  const key = storeFiles(deps).active;
  if (ensured.has(key)) return null;
  const result = migrateLegacyThreads(deps);
  try {
    clearSettledTakeovers(deps);
  } catch {
    // takeover.json unreadable (a hand edit): tried again by the next process; nothing else waits on it.
  }
  try {
    queueSettledCodexArchives(deps);
  } catch {
    // cli-sessions.json unreadable or its backup refused: tried again by the next process.
  }
  try {
    queueSettledClaudeRemoteControlOff(deps);
  } catch {
    // The same: tried again by the next process.
  }
  try {
    mergeTwinThreads(deps);
  } catch {
    // The same: tried again by the next process.
  }
  ensured.add(key);
  return result;
}

export const THREAD_ID_FORMS_MIGRATION = "thread-id-forms";

/** The settle marks of a record: they go with its state, from whichever copy of a thread changed last. */
const SETTLE_FIELDS = ["settledAt", "settledNote", "wakeRecord", "reopenedAt", "botSettledAt"];

/**
 * One record out of the two a thread had under both forms of its T3 id. `keep` (the older record: its id is the one T3
 * gave when the bot launched or forked the thread) stands; a field it lacks is filled from the other, the PR links of
 * both are kept, and the state and settle marks are those of the copy that changed last (the higher `rev`).
 */
function mergeTwinRecords(keep, other) {
  const merged = { ...other.rec, ...keep.rec };
  for (const [k, v] of Object.entries(other.rec)) if ((keep.rec[k] === undefined || keep.rec[k] === null) && v !== null && v !== undefined) merged[k] = v;
  if (Array.isArray(keep.rec.prUrls) || Array.isArray(other.rec.prUrls)) {
    merged.prUrls = cleanField("prUrls", [...(keep.rec.prUrls ?? []), ...(other.rec.prUrls ?? [])]);
  }
  const latest = revOf(other.rec) > revOf(keep.rec) ? other : keep;
  for (const k of SETTLE_FIELDS) {
    if (Object.hasOwn(latest.rec, k)) merged[k] = latest.rec[k];
    else delete merged[k];
  }
  return { rec: merged, state: latest.state };
}

/** The groups of the view's T3 records that share a thread's own id, among them a bare id and a project one (no I/O). */
function twinGroups(entries) {
  const groups = new Map();
  for (const e of entries) {
    const own = recordBackend(e.rec) === "t3" ? ownThreadId(e.rec.threadId) : null;
    if (own) groups.set(own, [...(groups.get(own) ?? []), e]);
  }
  return [...groups.values()].filter((g) => g.some((e) => isBareThreadId(e.rec.threadId)) && g.some((e) => !isBareThreadId(e.rec.threadId)));
}

/**
 * The merge of the records a thread has under both forms of its T3 id (`<uuid>` and `thread:project:<project>:<uuid>`,
 * lib/thread-id-forms.js) into one: a thread is held under one form only, so the second record is a duplicate that split
 * what the store knows of it (and made one form fail the bot's own-thread check). Only a bare and a project record of
 * one bot are merged (mergeTwinRecords); anything less plain is left as it is. The record that stands keeps its id,
 * whichever form it is: ids are never rewritten, because T3 answers only to the form it holds. Checked on the store's
 * cached view without the lock, so a store with no such pair costs a pass over its records and writes nothing. With
 * pairs: under the store's lock, both store files are copied into `migrate-backup/<time>-thread-id-forms/` before
 * anything changes, the dropped record's takeover moves to the one that stands, and what was done is recorded in
 * `migrations` (`{ name, at, backup, merged: [{ kept, dropped }], skipped }`). Run by ensureThreadStore.
 * @returns {object | null} the migration's record, or null when no pair was merged
 */
export function mergeTwinThreads(deps = {}) {
  const files = storeFiles(deps);
  if (!existsSync(files.active) && !existsSync(files.settled)) return null;
  if (!twinGroups(view(deps).byId.values()).length) return null;
  const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
  return withFileLock(
    files.lock,
    () => {
      const first = openTx(files);
      let backup = null;
      const merged = [];
      let skipped = 0;
      for (const group of twinGroups(first.all())) {
        const bare = group.filter((e) => isBareThreadId(e.rec.threadId));
        const full = group.filter((e) => !isBareThreadId(e.rec.threadId));
        if (bare.length !== 1 || full.length !== 1 || bare[0].rec.bot.toLowerCase() !== full[0].rec.bot.toLowerCase()) {
          skipped++;
          continue;
        }
        if (!backup) {
          backup = path.join(deps.dir ? path.join(deps.dir, "migrate-backup") : migrateBackupDir(), `${nowIso.replace(/[:.]/g, "-")}-${THREAD_ID_FORMS_MIGRATION}`);
          mkdirSync(backup, { recursive: true, mode: 0o700 });
          for (const f of [files.active, files.settled]) if (existsSync(f)) backupInto(backup, f);
        }
        const [a, b] = [bare[0], full[0]];
        const created = [String(a.rec.createdAt ?? ""), String(b.rec.createdAt ?? "")];
        const aFirst = created[0] !== created[1] ? created[0] < created[1] : revOf(a.rec) <= revOf(b.rec);
        const [keep, other] = aFirst ? [a, b] : [b, a];
        // One transaction per merge: each writes its files in an order that never leaves a thread in neither.
        const tx = openTx(files);
        const next = mergeTwinRecords(tx.get(keep.rec.threadId), tx.get(other.rec.threadId));
        tx.put(next.rec, next.state, nowIso);
        tx.drop(other.rec.threadId);
        // The takeover is copied before the records are merged and the old entry dropped after, so a crash in between
        // leaves the pair to merge again (the copy is kept) or a stale entry for an id no thread has, never a lost takeover.
        copyTakeover(other.rec.threadId, keep.rec.threadId, deps);
        tx.commit();
        dropTakeover(other.rec.threadId, deps);
        merged.push({ kept: keep.rec.threadId, dropped: other.rec.threadId });
      }
      if (!merged.length) return null;
      const result = { name: THREAD_ID_FORMS_MIGRATION, at: nowIso, backup, merged, skipped };
      const last = openTx(files);
      last.commit({ migrations: [...last.migrations, result] });
      return result;
    },
    deps,
  );
}

const takeoverDeps = (deps) => ({ ...deps, takeoverFile: deps.takeoverFile ?? (deps.dir ? path.join(deps.dir, "takeover.json") : undefined) });

/** `from`'s takeover entry (takeover.json) is also `to`'s, unless `to` has one already. */
function copyTakeover(from, to, deps) {
  const d = takeoverDeps(deps);
  const held = readTakeovers(d).threads[from];
  if (held) updateTakeover(to, (prev) => prev ?? held, d);
}

/** Drop `id`'s takeover entry. */
function dropTakeover(id, deps) {
  updateTakeover(id, () => null, takeoverDeps(deps));
}

export const SETTLED_TAKEOVERS_MIGRATION = "settled-takeovers";

/**
 * The one-time drop of the takeover entries (takeover.json, lib/state/takeover-store.js) of threads the store has
 * Settled. Versions before settling dropped a thread's takeover kept it, so the setup page and `sessions` showed a
 * settled thread as taken over. Under the store's lock: takeover.json is copied into
 * `migrate-backup/<time>-settled-takeovers/` before anything is dropped from it, and the migration is recorded in
 * `migrations` (`{ name, at, backup, cleared }`) so it never runs again. A store not made yet, or no takeover.json,
 * has nothing to clear (and nothing is written).
 * @returns {object | null} the migration's record, or null when it had run already (or had nothing to look at)
 */
export function clearSettledTakeovers(deps = {}) {
  const files = storeFiles(deps);
  const takeoverFile = deps.takeoverFile ?? (deps.dir ? path.join(deps.dir, "takeover.json") : takeoverStatePath());
  // No takeover file: nothing can be stale (a takeover made from now on ends when its thread settles).
  if (!existsSync(takeoverFile) || (!existsSync(files.active) && !existsSync(files.settled))) return null;
  if (view(deps).migrations.some((m) => m.name === SETTLED_TAKEOVERS_MIGRATION)) return null;
  const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
  return withFileLock(
    files.lock,
    () => {
      const tx = openTx(files);
      if (tx.migrations.some((m) => m.name === SETTLED_TAKEOVERS_MIGRATION)) return null;
      const settledIds = tx.all().filter((e) => e.state === "settled").map((e) => e.rec.threadId);
      let backup = null;
      const cleared = clearTakeovers(settledIds, { ...deps, takeoverFile }, {
        before(file) {
          backup = path.join(deps.dir ? path.join(deps.dir, "migrate-backup") : migrateBackupDir(), `${nowIso.replace(/[:.]/g, "-")}-${SETTLED_TAKEOVERS_MIGRATION}`);
          mkdirSync(backup, { recursive: true, mode: 0o700 });
          backupInto(backup, file);
        },
      });
      const result = { name: SETTLED_TAKEOVERS_MIGRATION, at: nowIso, backup, cleared: cleared.length };
      tx.commit({ migrations: [...tx.migrations, result] });
      return result;
    },
    deps,
  );
}

export const CODEX_SETTLED_ARCHIVE_MIGRATION = "codex-settled-archive";

/**
 * The one-time archive, in the ChatGPT app, of the codex sessions settled before settling one archived its thread
 * there (lib/backend/codex/settle.js). The session registry holds only the sessions a bot launched, so no other
 * Codex thread is touched. Under the store's lock: cli-sessions.json is copied into
 * `migrate-backup/<time>-codex-settled-archive/` before anything in it changes, then each settled codex session that
 * isn't gone (deleted in Codex) is marked to be let go of (`codex.releaseAfterTurn`, lib/backend/codex/writer.js),
 * which for a settled session is archiving it: the watcher archives each once no turn runs in it, starting the Codex
 * daemon if it must (lib/backend/codex/live.js); one archived already stays so. The migration is recorded in
 * `migrations` (`{ name, at, backup, queued }`; `backup` null when no session was settled) so it never runs again. No
 * registry, or no store yet: nothing to look at (and nothing is written).
 * @returns {object | null} the migration's record, or null when it had run already (or had nothing to look at)
 */
export function queueSettledCodexArchives(deps = {}) {
  const files = storeFiles(deps);
  const registryFile = deps.registryFile ?? (deps.dir ? path.join(deps.dir, "cli-sessions.json") : sessionRegistryPath());
  if (!existsSync(registryFile) || (!existsSync(files.active) && !existsSync(files.settled))) return null;
  if (view(deps).migrations.some((m) => m.name === CODEX_SETTLED_ARCHIVE_MIGRATION)) return null;
  const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
  return withFileLock(
    files.lock,
    () => {
      const tx = openTx(files);
      if (tx.migrations.some((m) => m.name === CODEX_SETTLED_ARCHIVE_MIGRATION)) return null;
      let backup = null;
      const queued = updateSessions(
        (sessions) => {
          const due = Object.values(sessions).filter((r) => isRecord(r) && r.backend === "codex" && r.settledAt != null && !r.goneAt);
          if (!due.length) return 0;
          backup = path.join(deps.dir ? path.join(deps.dir, "migrate-backup") : migrateBackupDir(), `${nowIso.replace(/[:.]/g, "-")}-${CODEX_SETTLED_ARCHIVE_MIGRATION}`);
          mkdirSync(backup, { recursive: true, mode: 0o700 });
          backupInto(backup, registryFile);
          for (const r of due) r.codex = { ...(r.codex ?? {}), releaseAfterTurn: true };
          return due.length;
        },
        { registryFile, ...(deps.now ? { now: deps.now } : {}) },
      );
      const result = { name: CODEX_SETTLED_ARCHIVE_MIGRATION, at: nowIso, backup, queued };
      tx.commit({ migrations: [...tx.migrations, result] });
      return result;
    },
    deps,
  );
}

export const CLAUDE_SETTLED_RC_OFF_MIGRATION = "claude-settled-rc-off";

/**
 * The one-time turn-off of the Remote Control of the claude sessions settled (or archived) before settling did that
 * (lib/backend/claude/rc-settle.js). The session registry holds only the sessions a bot launched, so no other Claude
 * Code session is touched. Under the store's lock: cli-sessions.json is copied into
 * `migrate-backup/<time>-claude-settled-rc-off/` before anything in it changes, then each such session that isn't gone
 * and has no outcome yet is marked pending (`claude.remoteControlOff`); the watcher then records the ones whose Remote
 * Control isn't on as `off` at once, and turns it off in the others, one at a time, once each is idle. Recorded in
 * `migrations` (`{ name, at, backup, queued }`; `backup` null when there was none to queue) so it never runs again.
 * @returns {object | null} the migration's record, or null when it had run already (or had nothing to look at)
 */
export function queueSettledClaudeRemoteControlOff(deps = {}) {
  const files = storeFiles(deps);
  const registryFile = deps.registryFile ?? (deps.dir ? path.join(deps.dir, "cli-sessions.json") : sessionRegistryPath());
  if (!existsSync(registryFile) || (!existsSync(files.active) && !existsSync(files.settled))) return null;
  if (view(deps).migrations.some((m) => m.name === CLAUDE_SETTLED_RC_OFF_MIGRATION)) return null;
  const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
  return withFileLock(
    files.lock,
    () => {
      const tx = openTx(files);
      if (tx.migrations.some((m) => m.name === CLAUDE_SETTLED_RC_OFF_MIGRATION)) return null;
      let backup = null;
      const queued = updateSessions(
        (sessions) => {
          const due = Object.values(sessions).filter(
            (r) => isRecord(r) && r.backend === "claude" && (r.settledAt != null || r.archivedAt != null) && !r.goneAt && !r.claude?.remoteControlOff,
          );
          if (!due.length) return 0;
          backup = path.join(deps.dir ? path.join(deps.dir, "migrate-backup") : migrateBackupDir(), `${nowIso.replace(/[:.]/g, "-")}-${CLAUDE_SETTLED_RC_OFF_MIGRATION}`);
          mkdirSync(backup, { recursive: true, mode: 0o700 });
          backupInto(backup, registryFile);
          for (const r of due) r.claude = { ...(r.claude ?? {}), remoteControlOff: { state: "pending", reason: "migration", at: nowIso } };
          return due.length;
        },
        { registryFile, ...(deps.now ? { now: deps.now } : {}) },
      );
      const result = { name: CLAUDE_SETTLED_RC_OFF_MIGRATION, at: nowIso, backup, queued };
      tx.commit({ migrations: [...tx.migrations, result] });
      return result;
    },
    deps,
  );
}

/**
 * The one-time move of every thread the older files hold into the store. Under the store's lock and each old
 * file's: every old file is copied into `migrate-backup/<time>-thread-store/` (with the store's own files, if any),
 * each thread is added with its state (Settled when the watcher's Settled section has it, with its last wake
 * record; every other one Active, which the watcher settles again on its first pass if it is done), every CLI
 * session in cli-sessions.json the logs miss is added too, the store is written, and only then are the old files
 * removed. A thread the store already has keeps its record and state (a missing field is filled in), so a run cut
 * short and run again, or one that finds a file an older version wrote since, adds only what is new. Nothing is
 * read from the old files after this.
 * @returns {object | null} `{ at, backup, sources, added, active, settled, unreadable }`, or null when there was nothing
 */
export function migrateLegacyThreads(deps = {}) {
  const found = legacyFiles(deps);
  if (!found.logs.length && !found.settled.length && !registryOnly(deps)) return null;
  const files = storeFiles(deps);
  const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
  return withFileLock(
    files.lock,
    () =>
      withFileLocks(
        [...found.logs, ...found.settled].map((f) => f.file),
        () => {
          // Looked for again with the locks held: another process may have just moved them.
          const again = legacyFiles(deps);
          const sources = [...again.logs, ...again.settled].filter((f) => existsSync(f.file));
          if (!sources.length && !registryOnly(deps)) return null;
          // Nothing to back up when only the registry (which stays as it is) has sessions for a store not made yet.
          let backup = null;
          if (sources.length) {
            backup = path.join(deps.dir ? path.join(deps.dir, "migrate-backup") : migrateBackupDir(), `${nowIso.replace(/[:.]/g, "-")}-thread-store`);
            mkdirSync(backup, { recursive: true, mode: 0o700 });
            for (const f of [...sources.map((s) => s.file), files.active, files.settled]) if (existsSync(f)) backupInto(backup, f);
          }

          const tx = openTx(files);
          let added = 0;
          let unreadable = 0;
          const settledBy = new Map();
          for (const s of again.settled) {
            const data = readJsonSafe(s.file, () => null);
            if (!obj(data)) {
              unreadable++;
              continue;
            }
            if (!s.real) continue;
            for (const [threadId, entry] of Object.entries(obj(data.threads) ?? {})) {
              if (!obj(entry) || typeof entry.bot !== "string" || !entry.bot || settledBy.has(threadId)) continue;
              settledBy.set(threadId, { ...entry, backend: s.backend });
            }
          }
          const addOrFill = (rec) => {
            const have = tx.get(rec.threadId) ?? (recordBackend(rec) === "t3" ? tx.twinOf(rec.threadId) : null);
            const entry = settledBy.get(rec.threadId);
            if (have) {
              const filled = { ...have.rec };
              let changed = false;
              for (const [k, val] of Object.entries(rec)) {
                if (!Object.hasOwn(filled, k) || filled[k] == null) {
                  if (val == null || JSON.stringify(filled[k]) === JSON.stringify(val)) continue;
                  filled[k] = val;
                  changed = true;
                }
              }
              // Settled by a watcher of an older version after the store had it Active.
              const settleNow = entry && have.state === "active" && String(entry.settledAt ?? "") > String(have.rec.updatedAt ?? "");
              if (settleNow) {
                filled.settledAt = entry.settledAt;
                if (obj(entry.record)) filled.wakeRecord = entry.record;
              }
              if (changed || settleNow) tx.put(filled, settleNow ? "settled" : have.state, nowIso);
              return;
            }
            const state = entry ? "settled" : "active";
            const next = { ...rec, ...(entry ? { settledAt: entry.settledAt ?? nowIso, ...(obj(entry.record) ? { wakeRecord: entry.record } : {}) } : {}) };
            tx.put(next, state, nowIso);
            added++;
          };

          // Each bot's log: its bot is the file's.
          const seen = new Set();
          for (const log of again.logs) {
            const data = readJsonSafe(log.file, () => null);
            if (!obj(data)) {
              unreadable++;
              continue;
            }
            for (const raw of Array.isArray(data.threads) ? data.threads : []) {
              if (!obj(raw) || typeof raw.threadId !== "string" || !raw.threadId) continue;
              // A thread in two logs is the first one's (as the watcher read them); the other only fills in fields.
              seen.add(raw.threadId);
              const { threadId, ...rest } = raw;
              addOrFill({ ...rest, threadId, bot: log.bot, backend: recordBackend(raw), title: typeof raw.title === "string" ? raw.title : null, ...(raw.worktreePath ? { worktreePath: normalizePathNative(raw.worktreePath) } : {}) });
            }
          }
          // CLI sessions the logs miss (the registry itself stays: it is the CLI backends' own state).
          const registry = registrySessions(deps);
          for (const s of Object.values(registry)) {
            if (!obj(s) || typeof s.threadId !== "string" || !s.threadId || typeof s.bot !== "string" || !s.bot || typeof s.backend !== "string") continue;
            addOrFill({
              threadId: s.threadId,
              bot: s.bot,
              backend: s.backend,
              title: typeof s.name === "string" ? s.name : null,
              ...(typeof s.worktree === "string" ? { worktreePath: normalizePathNative(s.worktree), workspace: "worktree" } : {}),
              ...(typeof s.branch === "string" ? { branch: s.branch } : {}),
              ...(typeof s.sessionId === "string" ? { sessionId: s.sessionId } : {}),
              createdAt: typeof s.startedAt === "string" ? s.startedAt : nowIso,
            });
          }
          // Settled entries of threads no log names (kept, so nothing the watcher knew is lost; one the store already has
          // settles it when newer, as addOrFill does for a logged one).
          for (const [threadId, entry] of settledBy) {
            if (seen.has(threadId)) continue;
            addOrFill({ threadId, bot: entry.bot, backend: entry.backend, title: null, createdAt: entry.settledAt ?? nowIso });
          }

          let active = 0;
          let settled = 0;
          for (const { state } of tx.all()) state === "active" ? active++ : settled++;
          const result = { at: nowIso, backup, sources: sources.length, added, active, settled, ...(unreadable ? { unreadable } : {}) };
          tx.commit({ migrations: [...tx.migrations, result] });
          // Only once the store is written: the old files go (their copies are in the backup folder).
          for (const f of sources) {
            try {
              unlinkSync(f.file);
            } catch (e) {
              if (e?.code !== "ENOENT") throw e;
            }
          }
          return result;
        },
        deps,
      ),
    deps,
  );
}
