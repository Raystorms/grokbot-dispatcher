import { runChild } from "./child.js";
import { assertDiskSpace, buildJob } from "./job.js";
import { queueConfig } from "./kinds.js";
import { withTurn } from "./queue.js";

/**
 * Run a command in the device's compute queue: as a job (lib/compute/job.js) that waits for its turn and holds it until
 * the command ends. The disk is looked at before it waits, so a full one is known at once, and again when its turn comes.
 * @param {object} request what buildJob takes
 * @param {{ settings?: object, stdio: any[], timeoutMs?: number, maxWaitMs?: number, onWait?: Function, onStart?: Function }} opts
 *   `settings`: `settings.json`'s `compute`; `timeoutMs` counts from the start of the command, not of the wait
 * @returns {Promise<{ job: object, result: { ok: boolean, exitCode: number | null, signal?: string, timedOut?: true },
 *   waitedMs: number, ranMs: number, nested?: true, disturbedBy?: string[] }>}
 */
export async function runQueued(request, { settings = {}, stdio, timeoutMs, maxWaitMs, onWait, onStart }, deps = {}) {
  const job = buildJob(request, settings, deps);
  assertDiskSpace(job, deps);
  const turn = await withTurn(
    job,
    async ({ env, started }) => {
      assertDiskSpace(job, deps);
      onStart?.(job);
      const ended = await runChild(request.argv, { cwd: request.cwd, stdio, env, timeoutMs, started });
      return { ok: ended.exitCode === 0 && !ended.timedOut, ...ended };
    },
    { config: queueConfig(settings), maxWaitMs, onWait },
    deps,
  );
  return { job, ...turn };
}
