// Over 400 lines: each migration is short, but they share the store's lock, backup and record rules; split one per
// file, each would repeat them.
import { constants as fsConstants, copyFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { botsDir, dryRunWatchDir, migrateBackupDir, sessionRegistryPath, takeoverStatePath, watchDir } from "../paths.js";
import { readJsonSafe, withFileLock } from "../json-store.js";
import { normalizePathNative } from "../worktree/paths.js";
import { DEFAULT_BACKEND, recordBackend } from "../backend/default.js";
import { isBareThreadId, ownThreadId } from "../thread-id-forms.js";
import { clearTakeovers, readTakeovers, updateTakeover } from "./takeover-store.js";
import { isRecord, updateSessions } from "./session-registry.js";
import { storeFiles, view, openTx, revOf, cleanField } from "./thread-store.js";

/**
 * The thread store's one-time migrations (lib/state/thread-store.js holds the store itself): ensureThreadStore, which
 * every command (but `hook`) and the watcher's start call first, moves what older versions kept in their own files into
 * the store (migrateLegacyThreads; nothing else reads those files), then runs the store's other one-time migrations
 * (clearSettledTakeovers, queueSettledCodexArchives, queueSettledClaudeRemoteControlOff, mergeTwinThreads), each
 * recorded by name in the store's `migrations`. Reading the store never migrates (nor writes anything).
 */

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);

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
const SETTLE_FIELDS = ["settledAt", "settledNote", "wakeRecord", "reopenedAt", "botSettledAt", "botStoppedAt"];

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
