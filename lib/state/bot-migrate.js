import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import {
  BOT_FILE_KINDS,
  botsFilePath,
  dataDir,
  dryRunWatchDir,
  migrateBackupDir,
  notifyConfigPath,
  sessionRegistryPath,
  threadStorePaths,
  watchDir,
} from "../paths.js";
import { readJsonForUpdate, readJsonSafe, withFileLock, writeJsonAtomic } from "../json-store.js";
import { secureSecretFile } from "../secret-file.js";
import { isBotId, parseBotId, readBots, updateBotEntry, validateBotName } from "./bots.js";
import { moveBotNotifyEntries, readNotifyConfig } from "./notify-config.js";
import { listThreads, renameStoreBot, storeSummary } from "./thread-store.js";

/**
 * `bot migrate --name <old> --id <id>`: the one-time move of a bot set up by name to its agent ID
 * (lib/state/bots.js). It moves
 * - the bot's own files, `<name>.sent.json`, `.read`, `.worktrees`, `.worktree-claims` (matched
 *   case-insensitively), to `<id>.<kind>.json`, as they are;
 * - its threads in the thread store (lib/state/thread-store.js), which take the ID as their `bot`;
 * - its notify.json entries (webhook with key and header, wake policy, pause threshold) to the ID;
 * - every `"bot": "<name>"` in the files all bots share: the CLI sessions registry, and the watcher's state,
 *   takeover and auto-resume files (the real watcher's and the dry run's);
 * and keeps the name as the bot's display name and worktree tag in bots.json (so its `<repo>-wt-<name>-<n>`
 * worktrees stay its own). Run again, it finds nothing left and changes nothing. Data the ID already has is never
 * overwritten: a conflict changes nothing. Every file it changes is copied first to
 * migrate-backup/<time>-<name>/ (notify.json's copy as private as the file). Never reads out a key or URL. A name
 * nothing is kept under is refused (a typo would otherwise tag the ID with it).
 */

/** Old names named files: no path separators, no characters Windows refuses, not `.` or `..`. */
const OLD_NAME_RE = /^[^\\/:*?"<>|\u0000-\u001f]{1,64}$/;

function codedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function validateOldName(raw) {
  const name = String(raw ?? "").trim();
  if (!OLD_NAME_RE.test(name) || /^\.+$/.test(name)) throw new Error("bot migrate needs --name <the bot's old name>, as its files are named");
  if (isBotId(name)) throw new Error(`"${name}" is already an agent ID: --name takes the bot's old name`);
  return name;
}

function listDir(dir) {
  try {
    return existsSync(dir) ? readdirSync(dir) : [];
  } catch {
    return [];
  }
}

/** The bot's own files under `name` (case-insensitive), by kind: [{ kind, from, to }], plus ambiguous kinds. */
function ownFiles(name, id) {
  const dir = dataDir();
  const names = listDir(dir);
  const lower = name.toLowerCase();
  const out = [];
  const ambiguous = [];
  for (const kind of BOT_FILE_KINDS) {
    const suffix = `.${kind}.json`;
    const hits = names.filter((f) => f.endsWith(suffix) && f.slice(0, -suffix.length).toLowerCase() === lower);
    if (hits.length > 1) ambiguous.push(kind);
    else if (hits.length) out.push({ kind, from: path.join(dir, hits[0]), to: path.join(dir, `${id}${suffix}`) });
  }
  return { files: out, ambiguous };
}

/**
 * The shared files that may say `"bot": "<name>"`: the sessions registry and each watch dir's state files (its
 * notify state per backend, takeovers, auto-resume opt-outs).
 */
function sharedFiles() {
  const out = new Set([sessionRegistryPath()]);
  for (const dir of new Set([watchDir(), dryRunWatchDir()])) {
    for (const f of listDir(dir)) {
      if (/^notify-state(\.[a-z0-9-]+)?\.json$/.test(f) || f === "takeover.json" || f === "auto-resume.json") out.add(path.join(dir, f));
    }
  }
  return [...out].filter((f) => existsSync(f));
}

/** Set every `bot` field equal to `lower` (case-insensitive) to `id`, anywhere in `value`; returns how many. */
function rewriteBotFields(value, lower, id) {
  let n = 0;
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    for (const [k, child] of Object.entries(v)) {
      if (k === "bot" && typeof child === "string" && child.toLowerCase() === lower && child !== id) {
        v[k] = id;
        n++;
      } else {
        walk(child);
      }
    }
  };
  walk(value);
  return n;
}

/** How many `bot` fields in the file name the old bot (an unreadable file: 0, and it is left alone). */
function countBotFields(file, lower, id) {
  const data = readJsonSafe(file, () => null);
  return data ? rewriteBotFields(structuredClone(data), lower, id) : 0;
}

/** What a migration would do, and what stops it. */
function plan(name, id) {
  const lower = name.toLowerCase();
  const { files, ambiguous } = ownFiles(name, id);
  const conflicts = [];
  for (const kind of ambiguous) conflicts.push(`${kind}: more than one ${kind} file differs only in case from "${name}"`);
  for (const f of files) if (existsSync(f.to)) conflicts.push(`${path.basename(f.to)} already exists`);
  const notify = moveBotNotifyEntries(name, id, { dryRun: true });
  for (const section of notify.conflicts) conflicts.push(`notify.json "${section}" already has an entry for the ID (or the name twice)`);
  const shared = sharedFiles()
    .map((file) => ({ file, count: countBotFields(file, lower, id) }))
    .filter((s) => s.count > 0);
  // The bot's threads in the store, as the old name (any case) still names them.
  const threads = listThreads({ bot: name }).filter((r) => r.bot !== id);
  const entry = readBots()[id] ?? {};
  if (entry.worktreeTag && entry.worktreeTag.toLowerCase() !== lower) {
    conflicts.push(`bots.json already has the ID migrated from "${entry.worktreeTag}"`);
  }
  const found = files.length > 0 || notify.moved.length > 0 || shared.length > 0 || threads.length > 0;
  // The name as the bot's files have it (they and its worktree folders were named by the same --bot), whatever
  // case --name was typed in: it becomes the display name and the worktree tag.
  const stem = threads[0]?.bot ?? (files[0] ? path.basename(files[0].from).slice(0, -`.${files[0].kind}.json`.length) : null);
  const notifyKey = Object.keys(readJsonSafe(notifyConfigPath(), () => null)?.bots ?? {}).find((k) => k.toLowerCase() === lower);
  const canonical = stem ?? notifyKey ?? name;
  return { files, notify: notify.moved, shared, threads: threads.length, found, tagged: Boolean(entry.worktreeTag), canonical, conflicts };
}

/** Copy every file the migration will change into a new backup folder (user-only); returns its path. */
function backup(name, p, nowIso, deps = {}) {
  const stamp = nowIso.replace(/[:.]/g, "-");
  const dir = path.join(migrateBackupDir(), `${stamp}-${name.replace(/[^A-Za-z0-9._-]/g, "_")}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const copy = (file, secret = false) => {
    if (!existsSync(file)) return;
    // Two shared files can share a name (each watch dir's notify-state.json): the second gets its folder's name in front.
    let dest = path.join(dir, path.basename(file));
    if (existsSync(dest)) dest = path.join(dir, `${path.basename(path.dirname(file))}-${path.basename(file)}`);
    if (!secret) {
      copyFileSync(file, dest);
      chmodSync(dest, 0o600);
      return;
    }
    // A secret's copy is secured under a temp name and only then given its own: one that can't be secured
    // (icacls failing on Windows, where the folder's 0700 means nothing) is removed, never left readable.
    const tmp = `${dest}.tmp`;
    copyFileSync(file, tmp);
    try {
      (deps.secureSecretFile ?? secureSecretFile)(tmp);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* gone */ }
      throw e;
    }
    renameSync(tmp, dest);
  };
  for (const f of p.files) copy(f.from);
  if (p.notify.length) copy(notifyConfigPath(), true);
  for (const s of p.shared) copy(s.file);
  if (p.threads) for (const f of [threadStorePaths().active, threadStorePaths().settled]) copy(f);
  copy(botsFilePath());
  return dir;
}

/** A wait for one file's lock, well under the watcher's spawn lock life (each step refreshes that lock). */
const STEP_LOCK_WAIT_MS = 5_000;

/**
 * Run `fn` holding every file's lock (in a fixed order, so two holders can't wait on each other); `keepAlive` runs
 * before each wait, so the watcher's spawn lock stays fresh however many there are.
 */
function withFileLocks(files, fn, keepAlive = () => {}) {
  const sorted = [...new Set(files)].sort();
  const take = (i) => {
    if (i === sorted.length) return fn();
    keepAlive();
    return withFileLock(sorted[i], () => take(i + 1), { lockWaitMs: STEP_LOCK_WAIT_MS });
  };
  return take(0);
}

function rewriteShared(file, lower, id) {
  return withFileLock(file, () => {
    let data;
    try {
      data = readJsonForUpdate(file, () => null);
    } catch {
      return 0;
    }
    if (!data) return 0;
    const n = rewriteBotFields(data, lower, id);
    if (n) writeJsonAtomic(file, data, { pretty: true });
    return n;
  }, { lockWaitMs: STEP_LOCK_WAIT_MS });
}

/**
 * Move the bot named `name` to its agent ID `id`. `deps.withWatcherStopped(fn)` runs the change with the watcher
 * stopped (lib/watcher/supervisor.js); `deps.nowIso` names the backup folder.
 * @returns {object} what moved (file names, notify.json sections, shared files and counts), the backup folder,
 *   whether the watcher was stopped; `alreadyMigrated` when there was nothing left to move
 */
export function migrateBot({ name: rawName, id: rawId }, deps = {}) {
  const name = validateOldName(rawName);
  const id = parseBotId(rawId);
  const lower = name.toLowerCase();
  const first = plan(name, id);
  if (first.conflicts.length) {
    throw codedError(`Nothing was changed: the ID ${id} already has data (or an earlier migration) that moving "${name}" would clash with`, "bot-migrate-conflict", {
      hint: `Conflicts: ${first.conflicts.join("; ")}. Move or remove the ID's data (or the name's) and run bot migrate again.`,
    });
  }
  if (!first.found) {
    // bots.json is written first, so a run that got that far and no further is picked up again above.
    if (first.tagged) return { ok: true, bot: id, name: readBots()[id]?.name ?? null, alreadyMigrated: true, moved: [], notify: [], updated: [] };
    throw new Error(`Nothing is kept under the name "${name}": \`bot list\` shows the names data is still kept under (legacy)`);
  }

  const run = deps.withWatcherStopped ?? ((fn) => fn({ watcherStopped: false }));
  return run(({ watcherStopped, keepAlive = () => {} }) => {
    // Planned again with the watcher gone: it may have written its state since.
    const p = plan(name, id);
    if (p.conflicts.length) {
      throw codedError(`Nothing was changed: the ID ${id} already has data (or an earlier migration) that moving "${name}" would clash with`, "bot-migrate-conflict", {
        hint: `Conflicts: ${p.conflicts.join("; ")}.`,
      });
    }
    const backupDir = backup(name, p, deps.nowIso ?? new Date().toISOString(), deps);
    // Every file's lock, old name's and ID's, held while the ID's are checked and the move is made: a command
    // writing an ID file (it read it missing) can't write over what moves in, and one the ID got since the plan
    // stops the run before anything (its webhook, bots.json) has changed.
    let display = null;
    let notify = [];
    const moved = [];
    withFileLocks(p.files.flatMap((f) => [f.from, f.to]), () => {
      const appeared = p.files.filter((f) => existsSync(f.to)).map((f) => path.basename(f.to));
      if (appeared.length) {
        throw codedError(`Nothing of "${name}" was moved: the ID got ${appeared.join(", ")} meanwhile`, "bot-migrate-conflict", {
          hint: `Conflicts: ${appeared.join(", ")} already exist${appeared.length === 1 ? "s" : ""}. Move or remove the ID's data (or the name's) and run bot migrate again.`,
        });
      }
      // notify.json first (one locked change, nothing on a conflict): an ID entry made since the plan (a `notify set`
      // meanwhile) stops the run before anything else changes.
      if (p.notify.length) {
        keepAlive();
        const res = moveBotNotifyEntries(name, id, {}, { lockWaitMs: STEP_LOCK_WAIT_MS });
        if (res.conflicts.length) {
          throw codedError(`notify.json got an entry for ${id} meanwhile: nothing of "${name}" was moved`, "bot-migrate-conflict", {
            hint: `Conflicts: notify.json ${res.conflicts.map((c) => `"${c}"`).join(", ")}. Remove one of the two entries and run bot migrate again.`,
          });
        }
        notify = res.moved;
      }
      // Then bots.json, before any file: once the ID has its tag, a run stopped part way (and run again) still
      // counts as this migration.
      keepAlive();
      updateBotEntry(id, (e) => {
        e.worktreeTag ??= p.canonical;
        if (!e.name) {
          try {
            e.name = validateBotName(p.canonical);
          } catch {
            /* an old name that can't be a display name: the bot sets one with --bot-name */
          }
        }
        display = e.name ?? null;
      }, { lockWaitMs: STEP_LOCK_WAIT_MS });
      for (const f of p.files) {
        renameSync(f.from, f.to);
        moved.push({ from: path.basename(f.from), to: path.basename(f.to) });
      }
    }, keepAlive);
    keepAlive();
    const updated = [];
    for (const s of p.shared) {
      keepAlive();
      const count = rewriteShared(s.file, lower, id);
      // Relative to the data folder: the dry run's watcher files share their names with the real watcher's.
      const rel = path.relative(dataDir(), s.file);
      if (count) updated.push({ file: rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : s.file, count });
    }
    if (p.threads) {
      keepAlive();
      const count = renameStoreBot(lower, id, { lockWaitMs: STEP_LOCK_WAIT_MS });
      if (count) updated.push({ file: "threads.*.json", count });
    }
    return { ok: true, bot: id, name: display, moved, notify, updated, watcherStopped, backup: backupDir };
  });
}

/**
 * Every bot by ID (bots.json and notify.json), with its display name, whether its webhook is set and how many
 * threads it has logged; and `legacy`: the old names data is still kept under (what `bot migrate` moves).
 */
export function listBots() {
  const names = readBots();
  const config = readNotifyConfig();
  const files = listDir(dataDir());
  const byBot = storeSummary().byBot;
  const threadsOf = (id) => Object.entries(byBot).reduce((n, [bot, c]) => (bot.toLowerCase() === id ? n + c.active + c.settled : n), 0);
  const ids = new Set([...Object.keys(names), ...Object.keys(config.bots ?? {}).filter(isBotId).map((k) => k.toLowerCase())]);
  for (const bot of Object.keys(byBot)) if (isBotId(bot)) ids.add(bot.toLowerCase());
  const bots = [...ids].sort().map((id) => ({
    id,
    name: names[id]?.name ?? null,
    webhook: Object.keys(config.bots ?? {}).some((k) => k.toLowerCase() === id),
    threads: threadsOf(id),
  }));
  const legacy = new Map();
  const note = (stem) => {
    if (!stem || isBotId(stem)) return;
    if (!legacy.has(stem.toLowerCase())) legacy.set(stem.toLowerCase(), stem);
  };
  for (const f of files) {
    for (const kind of BOT_FILE_KINDS) {
      const suffix = `.${kind}.json`;
      if (f.endsWith(suffix)) note(f.slice(0, -suffix.length));
    }
  }
  for (const bot of Object.keys(byBot)) note(bot);
  for (const key of Object.keys(config.bots ?? {})) note(key);
  return { bots, legacy: [...legacy.values()].sort((a, b) => a.localeCompare(b)) };
}
