import { mkdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { harnessDir } from "../paths.js";
import { listDir } from "../fs-paths.js";
import { readJsonSafe, writeJsonAtomic } from "../json-store.js";

/**
 * What the harness hooks remember of a session, one small file each in `harness/sessions/` (a hook is a process of its
 * own, so nothing else carries over from one to the next): `shown` (the rules it was given), `waiting` (texts of those that
 * didn't fit yet), `held` (the `before` rules that held a call once), `prompts` (how many it was sent), `from` (the folder it started in), `leadMerges` (its
 * brief says the lead merges) and `ticket` (it works for another thread and needs a checkout of its own). A subagent has a
 * file of its own, as it has a context of its own, with the `checkout` it was given and, once that went to someone else,
 * `lost`. `contextBytes` counts the UTF-8 additional context returned across events. Simultaneous writes can lose
 * a mark or an increment, so the counts are best effort.
 */

/** A session nobody touched for this long is over; its file is removed when another session starts. */
const KEEP_MS = 14 * 24 * 60 * 60_000;
/** Old files removed at one session's start, at most, so the sweep never slows it. */
const SWEEP_MAX = 50;

const dir = () => path.join(harnessDir(), "sessions");
const safe = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
const fileOf = ({ sessionId, agentId }) => path.join(dir(), `${safe(sessionId)}${agentId ? `.${safe(agentId)}` : ""}.json`);

/** The session's record, `{}` for one not seen before (or with no id). */
export function readHarnessSession(who) {
  const data = who.sessionId ? readJsonSafe(fileOf(who)) : null;
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

export function writeHarnessSession(who, state) {
  if (!who.sessionId) return;
  mkdirSync(dir(), { recursive: true });
  writeJsonAtomic(fileOf(who), state);
}

/** Removes the files of sessions long over, a few at a time. */
export function sweepHarnessSessions(now = Date.now()) {
  let removed = 0;
  for (const name of listDir(dir())) {
    if (removed >= SWEEP_MAX) return;
    const file = path.join(dir(), name);
    try {
      if (now - statSync(file).mtimeMs < KEEP_MS) continue;
      unlinkSync(file);
      removed++;
    } catch {
      /* another session's sweep took it */
    }
  }
}
