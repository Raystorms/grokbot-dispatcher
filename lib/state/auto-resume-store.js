import { existsSync } from "node:fs";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { autoResumeStatePath } from "../paths.js";

/**
 * Limit auto-resume is on by default: when a bot's thread stops on the account's usage limit, the
 * watcher has the backend resume it once the limit resets (t3: T3's own limit recovery). A bot opts a
 * thread out with `auto-resume --off`; the opt-out is kept here (auto-resume.json in the watch dir,
 * keyed by thread id) until `auto-resume` without `--off`, so it holds for every later limit stop too.
 */

/**
 * @returns {Record<string, { off: true, bot?: string, at: string }> | null} opted-out threads by id;
 *   null when the file can't be read (then nothing is armed: an opt-out in it may be unreadable)
 */
export function readAutoResumeOptOuts(deps = {}) {
  // Parsed JSON is never undefined, so undefined marks an unreadable file.
  const data = readJsonSafe(deps.autoResumeFile ?? autoResumeStatePath(), () => null, { corrupt: () => undefined });
  if (data === undefined) return null;
  return data && typeof data.threads === "object" && data.threads ? data.threads : {};
}

/** Opt the thread out (`off`) or back in. Locked: the CLI may run several at once. */
export function setAutoResumeOptOut(threadId, off, { bot } = {}, deps = {}) {
  const file = deps.autoResumeFile ?? autoResumeStatePath();
  if (!off && !existsSync(file)) return;
  updateJsonFile(
    file,
    (data) => {
      if (!data.threads || typeof data.threads !== "object") data.threads = {};
      if (off) data.threads[threadId] = { off: true, ...(bot ? { bot } : {}), at: new Date().toISOString() };
      else delete data.threads[threadId];
    },
    { ...deps, empty: () => ({ threads: {} }) },
  );
}
