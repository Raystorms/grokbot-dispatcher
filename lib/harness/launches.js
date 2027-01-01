import { checkoutAt, sameRepository } from "./checkout.js";
import { newTicket, withCheckoutNote } from "./worker-brief.js";

/**
 * T3's own ways to start a worker in a fresh worktree (under ~/.t3/worktrees), sent through the dispatcher's reuse
 * instead (lib/worktree/worker.js):
 * - `delegate_task` with `isolation: "worktree"`: T3 can't start a task in a checkout that exists, so it starts in its
 *   parent's with a note that has it get its own first (lib/harness/worker-brief.js);
 * - `t3_thread_launch` with a `worktree` workspace: T3 can, so the checkout is got here and the thread starts in it.
 * A launch on another machine or in another project is left as it is: its repository can't be told from here. So is a task
 * for an account without these hooks: nothing would keep it out of its parent's checkout.
 */

/** Whether the launch is for this thread's own project on this machine. */
function isHere({ environmentId, projectId }, env) {
  return !environmentId && (!projectId || (env.T3CODE_THREAD_ID ?? "").includes(`:${projectId}:`));
}

/**
 * Whether the task will run with these hooks, which are what keeps it out of its parent's checkout. One that names no
 * account runs on its parent's, where they run now.
 */
function hasHooks({ providerInstanceId, driverKind }, ready) {
  return (!providerInstanceId && !driverKind) || ready({ providerInstanceId, driverKind });
}

/** Where the launch starts from: where the thread is now, unless it went into another repository than it started in. */
function startOf(cwd, startedIn) {
  const [now, first] = [checkoutAt(cwd), checkoutAt(startedIn)];
  return !first || sameRepository(now, first) ? { checkout: now, cwd } : { checkout: first, cwd: startedIn };
}

/**
 * The launch's changed input and what its caller is told, `{ input, note }`, or null to leave it as it is.
 * @param {{ git: Function, env: object, prepare: Function, ready: Function }} deps `prepare`: lib/worktree/worker.js
 *   prepareWorkerCheckout; `ready`: lib/harness/install/ready.js hooksReady; `startedIn`: the folder the session started in
 */
export async function rerouteLaunch(event, { git, env, prepare, ready, startedIn = null }) {
  const { tool, input } = event.action;
  const { checkout, cwd } = startOf(event.cwd, startedIn);
  if (!checkout) return null;
  if (tool === "delegate_task" && input.isolation === "worktree" && isHere(input.target ?? {}, env)) {
    if (!(await hasHooks(input.target ?? {}, ready))) return null;
    const base = git(["rev-parse", "HEAD"], checkout.root)?.trim();
    if (!base) return null;
    const ticket = newTicket();
    return {
      input: { ...input, isolation: "shared", task: withCheckoutNote(input.task, { ticket, repoPath: checkout.root, base }) },
      note: `The task gets its own checkout from the dispatcher's pool (a free warm one, else a new one) instead of a fresh T3 worktree; its report names the path and branch. Ticket ${ticket}.`,
    };
  }
  const strategy = input.workspaceStrategy;
  if (tool === "t3_thread_launch" && strategy?.type === "worktree" && !strategy.repositories && isHere(input, env)) {
    const ref = strategy.baseRef;
    const base = ref && strategy.startFromOrigin && !/^(?:refs\/|origin\/)/.test(ref) ? `origin/${ref}` : ref;
    const got = await prepare({ repoPath: checkout.root, branch: strategy.branch, base, cwd, threadHolds: true });
    return {
      input: { ...input, workspaceStrategy: { type: "existing_worktree", worktreePath: got.path, branch: got.branch } },
      note: `The thread starts in ${got.path} on ${got.branch} (${got.reused ? "a free warm checkout, reused" : "a new checkout: none was free"}) instead of a fresh T3 worktree.`,
    };
  }
  return null;
}
