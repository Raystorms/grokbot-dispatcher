import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The review loop a code-writing launch appends to its prompt (`launch --review auto`, the default for one that works
 * in a worktree or on a branch): create the PR, then before each review round pick the reviewer afresh with
 * `pick --role review` (usage moves during a long run; lib/usage/pick.js takes only instances this machine can run,
 * else the thread's own review), fix, run the full test suite once on the final commit (sha, pass/fail counts and the
 * failures shared with main), and stop at "PR ready, review clean". The lead never writes or relays the review
 * step. The launch also picks once, to show in its output who would review now (lib/usage/pick.js pickReviewer).
 */

/** At most this many review rounds. */
const REVIEW_ROUNDS = 3;

/** The reviewer when no review candidate can run here: the thread reviews its own work with Claude's /code-review. */
export const SELF_REVIEW_METHOD = "/code-review";

/**
 * How to run a review with what a role pick chose (`reviewWith`): on that instance, model and effort with its review
 * method, in the thread itself when it runs there, else as a task delegated to it; with nothing picked, the thread's
 * own review (/code-review in Claude Code, else an explicit review prompt).
 */
export function reviewWithFor(candidate) {
  if (!candidate?.instance) {
    return "Review the PR's diff in this thread: run /code-review if this is Claude Code, else review it yourself with an explicit review prompt (correctness, tests, edge cases).";
  }
  const who = `instance ${candidate.instance}, model ${candidate.model}${candidate.effort ? `, effort ${candidate.effort}` : ""}`;
  const how = candidate.reviewMethod ? `with ${candidate.reviewMethod}` : "with an explicit review prompt";
  return `Review the PR on ${who}, ${how}: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).`;
}

const BIN = fileURLToPath(new URL("../../bin/grokbot-dispatcher.mjs", import.meta.url));

/**
 * This install's CLI as a thread on this machine runs it: by its full path, run with node (the same line works in
 * PowerShell, cmd and a POSIX shell; the `.cmd` wrapper would need `&` in PowerShell and doesn't run from bash), in the
 * OS's own path form.
 */
function cliCommand(args, { bin = BIN, platform = process.platform } = {}) {
  const native = platform === "win32" ? path.win32.normalize(bin) : bin.replace(/\\/g, "/");
  return `node "${native}" ${args}`;
}

/** The command a thread runs for its reviewer. */
export const reviewPickCommand = (where) => cliCommand("pick --role review --force --compact", where);

/** `--review <auto|off>` of launch (and next), as given; null when left out (launch decides: reviewWanted). */
export function parseReviewFlag(raw) {
  if (raw === undefined) return null;
  const v = String(raw).trim().toLowerCase();
  if (v === "auto" || v === "off") return v;
  throw new Error(`Invalid --review "${raw}" (auto or off)`);
}

/** Whether a launch gets the review loop: `--review auto`, or left out on a launch that writes code (worktree or branch). */
export function reviewWanted(review, { values, flags }) {
  if (review === "off") return false;
  if (review === "auto") return true;
  return Boolean(flags.worktree || values.branch);
}

/** The final test run: the full suite once, or in a repository with a verification policy (lib/repo/verify.js) what that says. */
const finalTests = (verifyPolicy) =>
  verifyPolicy
    ? `run \`${cliCommand("verify --full")}\` once on the final commit (this repo's verification policy: it runs the full suite, or says where the repo runs it instead; while working, the same command without \`--full\` runs the checks your changes call for)`
    : "run the full test suite once on the final commit";

/** The review-loop instruction appended to a code-writing launch's prompt. `verifyPolicy`: the repository has a verification policy. */
export function reviewInstruction({ command = reviewPickCommand(), verifyPolicy = false } = {}) {
  return [
    "When the code is done, finish with this review loop:",
    "1. Create the PR (or push to the one you work on).",
    `2. Right before each review round, pick the reviewer: run \`${command}\` and review with the instance, model and effort it returns, as its \`reviewWith\` says (usage changes during a run, so pick again every round). If that command fails, review the diff yourself that round (/code-review in Claude Code, else an explicit review prompt).`,
    `3. Fix what the review finds, then review again: at most ${REVIEW_ROUNDS} rounds. Stop early when a round flags only low-severity issues: fix those and don't review again.`,
    `4. At the final review, right before calling the PR ready, ${finalTests(verifyPolicy)} and report the commit sha, the pass/fail counts, and which failures are shared with main.`,
    '5. Stop at "PR ready, review clean" with a short list of what each round found. Never merge the PR.',
  ].join("\n");
}

/** The prompt with the review loop after it. */
export function withReviewLoop(prompt, opts) {
  return `${prompt}\n\n${reviewInstruction(opts)}`;
}
