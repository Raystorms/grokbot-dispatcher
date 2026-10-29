import { mkdirSync } from "node:fs";
import path from "node:path";
import { settledStatePath } from "../paths.js";
import { readJsonSafe, writeJsonAtomic } from "../json-store.js";

/**
 * The watcher's Settled section for one backend (`deps.backend`; left out: the default backend's), in
 * `settled.json` / `settled.<backend>.json` next to the notify state: `{ "version": 1, "threads": { "<threadId>":
 * { bot, settledAt, record? } } }`. A thread that is done (settled; on a CLI backend also archived, which a `stop`
 * sets) is moved here out of the watcher's active set, with its last recorded wake (`record`, without its payload)
 * so it doesn't wake again for that state when it comes back. Nothing here is polled, checked or woken for, and
 * nothing is dropped by age: an unsettled or unarchived thread (a bot's send revives a stopped CLI session) goes
 * back to the active set. Only the watcher's lane for that backend writes it, so it is written whole.
 */

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);

/** The section as `{ threads }` (a missing or damaged file reads as empty). */
export function readSettledThreads(deps = {}) {
  const data = readJsonSafe(deps.settledFile ?? settledStatePath(deps.backend));
  const threads = {};
  for (const [threadId, entry] of Object.entries(obj(data?.threads) ?? {})) {
    if (obj(entry) && typeof entry.bot === "string" && entry.bot) threads[threadId] = entry;
  }
  return { threads };
}

/** Write the whole section (the lane that owns it). */
export function writeSettledThreads(settled, deps = {}) {
  const file = deps.settledFile ?? settledStatePath(deps.backend);
  mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, { version: 1, threads: settled.threads ?? {} });
}
