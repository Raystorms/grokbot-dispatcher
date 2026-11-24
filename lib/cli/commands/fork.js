import { fail } from "../output.js";
import { assertBotMayUseThread } from "../../state/thread-access.js";
import { getThread, upsertThread } from "../../state/thread-store.js";
import { botAndThread, botAndThreadIds, recordCreatedThread } from "../helpers.js";
import { botDisplayName } from "../../state/bots.js";
import { titleNameFor } from "../../thread-title.js";
import { NO_PAUSE } from "../thread-pause.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `fork --bot <id> --thread <id> [--title <text>] [--from-run <runId>] [--no-pause] [--any-thread]
     The fork takes the thread's own pause thresholds; --no-pause gives it none.`;

export function validateArgs(parsed, cmd) {
  if (parsed.flags.run) fail("fork takes the run as --from-run <runId>");
  return botAndThreadIds(cmd, parsed);
}

/**
 * `fork --bot <id> --thread <id> [--title <text>] [--from-run <runId>] [--no-pause] [--any-thread]`. The fork takes the
 * source's own pause thresholds; `--no-pause` gives it none on either window instead.
 */
export async function run(parsed, cmd) {
  const { values, flags } = parsed;
  // --run is the watcher's yes/no flag; a run id given that way would be silently dropped.
  if (flags.run) fail("fork takes the run as --from-run <runId>");
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, flags);
  const botName = titleNameFor(bot, botDisplayName(bot));
  await worker.connect();
  const source = await worker.threads.get(threadId);
  const forked = await worker.organize.fork({
    threadId,
    runId: values["from-run"],
    title: values.title,
    shellTitle: source?.title,
    botName,
  });
  const logged = getThread(threadId);
  // The source's own pause thresholds (5-hour and weekly), each only when it has one.
  const ownPauseAt = {};
  if (flags["no-pause"]) Object.assign(ownPauseAt, NO_PAUSE);
  else for (const field of ["pauseAt", "pauseAtWeekly"]) if (logged && Object.prototype.hasOwnProperty.call(logged, field)) ownPauseAt[field] = logged[field];
  recordCreatedThread(forked.forkThreadId, "Fork", () =>
    upsertThread({
      bot,
      threadId: forked.forkThreadId,
      backend: worker.backend,
      projectId: source?.projectId ?? logged?.projectId,
      projectTitle: logged?.projectTitle,
      instanceId: source?.instanceId ?? logged?.instanceId,
      model: source?.model ?? logged?.model,
      workspace: logged?.workspace ?? (source?.worktreePath ? "worktree" : "local"),
      worktreePath: source?.worktreePath ?? logged?.worktreePath,
      branch: source?.branch ?? logged?.branch ?? null,
      title: forked.title,
      forkedFrom: threadId,
      ...ownPauseAt,
      createdAt: new Date().toISOString(),
    }),
  );
  const { forkThreadId, ...rest } = forked;
  return { ok: true, sourceThreadId: threadId, threadId: forkThreadId, ...rest, ...(flags["no-pause"] ? { noPause: true } : {}) };
}
