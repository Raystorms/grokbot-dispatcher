import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactedError } from "../redact.js";
import { resolveAutoPick, reviewWithFor, SELF_REVIEW_METHOD } from "./pick.js";

/**
 * The review loop a code-writing launch appends to its prompt (`launch --review auto`, the default for one that works
 * in a worktree or on a branch): create the PR, then before each review round pick the reviewer afresh with
 * `pick --role review` (usage moves during a long run; lib/usage/pick.js takes only instances this machine can run,
 * else the thread's own review), fix, run the full test suite once on the final commit (sha, pass/fail counts and the
 * failures shared with main), and stop at "PR ready, review clean". The lead never writes or relays the review
 * step. The launch also picks once, to show in its output who would review now.
 */

/** At most this many review rounds. */
export const REVIEW_ROUNDS = 3;

const BIN = fileURLToPath(new URL("../../bin/grokbot-dispatcher.mjs", import.meta.url));

/**
 * The command a thread on this machine runs for its reviewer: this install's CLI by its full path, run with node (the
 * same line works in PowerShell, cmd and a POSIX shell; the `.cmd` wrapper would need `&` in PowerShell and doesn't run
 * from bash), in the OS's own path form.
 */
export function reviewPickCommand({ bin = BIN, platform = process.platform } = {}) {
  const native = platform === "win32" ? path.win32.normalize(bin) : bin.replace(/\\/g, "/");
  return `node "${native}" pick --role review --force --compact`;
}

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

/** The thread's own review, when nothing can be picked (no usage, or nothing usable here). */
function selfReviewer(reason) {
  return { instance: null, model: null, reviewMethod: SELF_REVIEW_METHOD, reviewWith: reviewWithFor(null), selfReview: true, reason };
}

/**
 * Who would review now, for the launch's output: `{ instance, model, effort?, reviewMethod?, reviewWith, reason,
 * selfReview?, fallback?, forced? }`. The thread picks again before each round. Never fails a launch: a pick that
 * can't be made falls back to the thread's own review, with the reason. Under its floor is no reason to skip a
 * review: the floor is forced.
 */
export async function pickReviewer(worker, { settings, now, readUsage, readLoad, resolve = resolveAutoPick } = {}) {
  try {
    const p = await resolve(worker, { role: "review", force: true, settings, now, readUsage, readLoad });
    if (!p.instance) return selfReviewer(p.reason);
    return {
      instance: p.instance,
      model: p.model ?? null,
      ...(p.effort ? { effort: p.effort } : {}),
      // A candidate configured without one: an explicit review prompt, never Claude's /code-review on another provider.
      ...(p.reviewMethod ? { reviewMethod: p.reviewMethod } : {}),
      reviewWith: p.reviewWith ?? reviewWithFor(p),
      reason: p.reason,
      ...(p.fallback ? { fallback: true } : {}),
      ...(p.forced ? { forced: true } : {}),
    };
  } catch (e) {
    return selfReviewer(`no reviewer could be picked (${redactedError(e)}): the thread reviews its own work`);
  }
}

/** The review-loop instruction appended to a code-writing launch's prompt. */
export function reviewInstruction({ command = reviewPickCommand() } = {}) {
  return [
    "When the code is done, finish with this review loop:",
    "1. Create the PR (or push to the one you work on).",
    `2. Right before each review round, pick the reviewer: run \`${command}\` and review with the instance, model and effort it returns, as its \`reviewWith\` says (usage changes during a run, so pick again every round). If that command fails, review the diff yourself that round (/code-review in Claude Code, else an explicit review prompt).`,
    `3. Fix what the review finds, then review again: at most ${REVIEW_ROUNDS} rounds. Stop early when a round flags only low-severity issues: fix those and don't review again.`,
    "4. At the final review, right before calling the PR ready, run the full test suite once on the final commit and report the commit sha, the pass/fail counts, and which failures are shared with main.",
    '5. Stop at "PR ready, review clean" with a short list of what each round found. Never merge the PR.',
  ].join("\n");
}

/** The prompt with the review loop after it. */
export function withReviewLoop(prompt, opts) {
  return `${prompt}\n\n${reviewInstruction(opts)}`;
}
