import { redactedError } from "../redact.js";
import { resolveAutoPick, SELF_REVIEW_METHOD } from "./pick.js";

/**
 * The review loop a code-writing launch appends to its prompt (`launch --review auto`, the default for one that works
 * in a worktree or on a branch): the reviewer `pick --role review` chooses for this machine (lib/usage/pick.js: only
 * instances that are set up, enabled and signed in here; else the thread's own /code-review), and the steps from PR to
 * "PR ready, review clean". The lead then never writes or relays the review step.
 */

/** At most this many review rounds. */
export const REVIEW_ROUNDS = 3;

/** `--review <auto|off>` of launch (and next), as given; null when left out (launch decides: reviewDefault). */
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

/** The thread's own /code-review, when nothing else can be picked (no usage, or nothing usable here). */
function selfReviewer(reason) {
  return { instance: null, model: null, reviewMethod: SELF_REVIEW_METHOD, selfReview: true, reason };
}

/**
 * The reviewer for this machine: `{ instance, model, effort?, reviewMethod, reason, selfReview?, fallback? }`. Never
 * fails a launch: a pick that can't be made (usage unreadable, every candidate under its floor) falls back to the
 * thread's own /code-review, with the reason. Under its floor is no reason to skip a review: the floor is forced.
 */
export async function pickReviewer(worker, { settings, now, readUsage, readLoad, resolve = resolveAutoPick } = {}) {
  try {
    const p = await resolve(worker, { role: "review", force: true, settings, now, readUsage, readLoad });
    return {
      instance: p.instance ?? null,
      model: p.model ?? null,
      ...(p.effort ? { effort: p.effort } : {}),
      reviewMethod: p.reviewMethod ?? SELF_REVIEW_METHOD,
      reason: p.reason,
      ...(p.selfReview ? { selfReview: true } : {}),
      ...(p.fallback ? { fallback: true } : {}),
      ...(p.forced ? { forced: true } : {}),
    };
  } catch (e) {
    return selfReviewer(`no reviewer could be picked (${redactedError(e)}): the thread reviews its own work with ${SELF_REVIEW_METHOD}`);
  }
}

/** How the instruction names the reviewer: `codex/gpt-6.2-sol (Codex review skill)`, or the thread's own /code-review. */
export function reviewerLabel(reviewer) {
  if (reviewer.selfReview || !reviewer.instance) return `Claude's ${reviewer.reviewMethod ?? SELF_REVIEW_METHOD}, run in this thread`;
  const effort = reviewer.effort ? `, ${reviewer.effort} effort` : "";
  return `${reviewer.instance}/${reviewer.model}${effort} via ${reviewer.reviewMethod ?? "an explicit review prompt"}`;
}

/** The review-loop instruction appended to a code-writing launch's prompt. */
export function reviewInstruction(reviewer) {
  return [
    "When the code is done, finish with this review loop:",
    "1. Create the PR (or push to the one you work on).",
    `2. Review it with ${reviewerLabel(reviewer)}.`,
    `3. Fix what the review finds, then review again: at most ${REVIEW_ROUNDS} rounds. Stop early when a round flags only low-severity issues: fix those and don't review again.`,
    '4. Stop at "PR ready, review clean" with a short list of what each round found. Never merge the PR.',
  ].join("\n");
}

/** The prompt with the review loop after it. */
export function withReviewLoop(prompt, reviewer) {
  return `${prompt}\n\n${reviewInstruction(reviewer)}`;
}
