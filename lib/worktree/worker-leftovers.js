import { existsSync } from "node:fs";
import { redactedError } from "../redact.js";
import { isWorkerActive, listWorkerCheckouts, noteWorkerSaved } from "../state/worker-checkouts.js";
import { pathsEqual } from "../fs-paths.js";
import { listSavedWork, savedWorkOut, saveWork } from "./saved-work.js";

/**
 * What workers that are gone left unfinished, saved when the next worker asks for a checkout (lib/worktree/worker.js): one
 * whose turn or subagent ended with edits uncommitted, one cancelled, and one not heard from for a day (its machine or
 * process went away). Their checkouts stay as they are; the one that replaces them learns what was saved.
 */

const LOOK_AT = 20;
const SHOWN = 5;
const PREFIX = "worker ";
const RECENT_MS = 24 * 60 * 60_000;
const CANCELLED = new Set(["cancelled", "interrupted"]);

/** Why the worker of `record` is gone, or null while it may be at work. */
async function goneWhy(record, worker, deps) {
  if (record.doneAt) return `${PREFIX}ended`;
  if (!isWorkerActive(record, deps)) return `${PREFIX}unreachable`;
  if (!record.threadId || !worker.supports("threads") || !worker.threads.owns(record.threadId)) return null;
  const thread = await worker.threads.get(record.threadId).catch(() => null);
  return CANCELLED.has(thread?.status) ? `${PREFIX}cancelled` : null;
}

/**
 * Save what the gone workers of the repository at `main` left, each once. Resolves to `{ savedWork, warnings }`: the
 * latest of a day, newest first, and what could not be saved. Never throws: the new worker gets its checkout either way.
 */
export async function saveWorkerLeftovers(worker, main, deps = {}) {
  const warnings = [];
  const now = deps.nowMs ?? Date.now();
  const due = (c) => pathsEqual(c.repo, main) && !(c.savedAt && c.savedAt >= (c.seenAt ?? c.takenAt)) && existsSync(c.path);
  for (const record of listWorkerCheckouts(deps).filter(due).slice(-LOOK_AT)) {
    try {
      const reason = await goneWhy(record, worker, deps);
      if (!reason) continue;
      await saveWork(record.path, { reason, threadId: record.threadId ?? null }, deps);
      noteWorkerSaved(record, deps);
    } catch (e) {
      warnings.push(`unfinished work in ${record.path} could not be saved: ${redactedError(e).slice(0, 200)}`);
    }
  }
  const recent = (s) => String(s.reason).startsWith(PREFIX) && now - Date.parse(s.savedAt) < RECENT_MS;
  const saved = (await listSavedWork(main, {}, deps).catch(() => [])).filter(recent);
  return { savedWork: saved.slice(0, SHOWN).map(savedWorkOut), warnings };
}
