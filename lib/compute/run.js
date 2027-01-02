import { runChild } from "./child.js";
import { assertDiskSpace, buildJob } from "./job.js";
import { queueConfig } from "./kinds.js";
import { withTurn } from "./queue.js";

/**
 * Run a command in the device's compute queue: as a job (lib/compute/job.js) that waits for its turn and holds it until
 * the command ends. The disk is looked at before it waits, so a full one is known at once, and again when its turn comes.
 * @param {object} request what buildJob takes
 * @param {{ settings?: object, stdio: any[] | (() => any[]), timeoutMs?: number, maxWaitMs?: number, onWait?: Function, atTurn?: Function, atEnd?: Function, onStart?: Function }} opts
 *   `settings`: `settings.json`'s `compute`; `timeoutMs` counts from the start of the command, not of the wait;
 *   `atTurn`: called when the turn comes, and what it resolves to, if anything, is the result (`instead`) and nothing runs;
 *   `atEnd(result, ranMs)`: called when the command ended, before the next job gets the turn
 * @returns {Promise<{ job: object, result: { ok: boolean, exitCode?: number | null, signal?: string, timedOut?: true, memoryStopped?: object, instead?: any },
 *   waitedMs: number, waitedHereMs: number, ranMs: number, nested?: true, disturbedBy?: string[] }>}
 */
export async function runQueued(request, { settings = {}, stdio, timeoutMs, maxWaitMs, onWait, atTurn, atEnd, onStart }, deps = {}) {
  const job = buildJob(request, settings, deps);
  assertDiskSpace(job, deps);
  const turn = await withTurn(
    job,
    async ({ env, started, memoryStop }) => {
      const instead = await atTurn?.();
      if (instead) return { ok: true, instead };
      assertDiskSpace(job, deps);
      onStart?.(job);
      const from = Date.now();
      const ended = await runChild(request.argv, { cwd: request.cwd, stdio: typeof stdio === "function" ? stdio() : stdio, env, timeoutMs, started });
      const memoryStopped = memoryStop();
      const result = { ok: ended.exitCode === 0 && !ended.timedOut && !memoryStopped, ...ended, ...(memoryStopped ? { memoryStopped } : {}) };
      await atEnd?.(result, Date.now() - from);
      return result;
    },
    { config: queueConfig(settings), maxWaitMs, onWait },
    deps,
  );
  return { job, ...turn };
}
