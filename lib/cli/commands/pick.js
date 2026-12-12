import { callingT3ThreadId } from "../../env.js";
import { workerFor } from "../helpers.js";
import { validatePickFlags } from "../../usage/pick-config.js";
import { resolveAutoPick } from "../../usage/pick.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `pick (--difficulty <1-5> | --role <review|creative>) [--project <id|title|path>] [--min-session <percent>] [--long | --short] [--force] [--compact] [--explain]
     --compact: just the pick (instance, model, effort, reviewMethod, reviewWith: how to run the
     review with it). --force: the best under its floor rather than none. --explain: also every
     account here and every candidate, with its pacing and why it lost. Read only.
     Choose an account (provider instance), model and effort from weekly usage pacing (no --bot,
     nothing secret). Each tier's candidate runs on every account of its provider on this machine
     (two Claude sign-ins: both), each paced on its own. Coding uses --difficulty 1-5; reviews
     --role review (also reviewMethod; nothing usable: selfReview, /code-review in the thread);
     creative work --role creative (gpt-6.3-astra on codex first, paced like the others).
     Takes only accounts set up, enabled and signed in here, never a pick.blocked model, and
     never one T3 has turned off, everywhere or for --project (left out: the project of the
     T3 thread running pick, if any): it is in dropped with why.
     Drops candidates below the 5-hour session floor (default 15%; --long 20%, --short 10%;
     --min-session overrides) or without limits data (unless the only option left), and picks
     the most weekly slack (actual left minus expected left). Within 7 points, tie-breaks by
     fewest threads running, starting or queued on that account across all bots.
     Tiers live in config/pick.json; override in settings.json under pick (blocked, accounts).`;

/** `pick --compact`: what a thread needs to run its review round (or a launch), nothing more. */
function compactPick(picked) {
  return {
    ok: true,
    ...(picked.role ? { role: picked.role } : { difficulty: picked.difficulty }),
    instance: picked.instance,
    model: picked.model,
    ...(picked.effort ? { effort: picked.effort } : {}),
    ...(picked.reviewMethod ? { reviewMethod: picked.reviewMethod } : {}),
    ...(picked.reviewWith ? { reviewWith: picked.reviewWith } : {}),
    ...(picked.selfReview ? { selfReview: true } : {}),
    ...(picked.fallback ? { fallback: true } : {}),
    ...(picked.forced ? { forced: true } : {}),
    reason: picked.reason,
    ...(picked.explain ? { explain: picked.explain } : {}),
  };
}

/**
 * `pick (--difficulty <1-5> | --role <review|creative>) [--min-session <percent>] [--long | --short] [--force] [--compact] [--explain]`:
 * choose the account (provider instance), model and effort with the most weekly pace slack whose 5-hour
 * session window clears the floor, across every account of each candidate's provider on this machine, tie-breaking near-ties by fewest active threads on
 * that provider across all bots. Reads the same limits `usage` shows; works without
 * `--bot` (from inside a dispatched thread too: it reads, never writes or starts anything) and prints nothing secret
 * (no emails, tokens or paths). An instance T3 has turned off, everywhere or in `--project` (else in the project of the
 * T3 thread running it), is never picked. A role pick takes only an instance this machine can run; a review pick says how to run the review
 * with it (`reviewWith`). `--compact`: just the pick (compactPick). `--force`: one under its floor rather than none.
 * `--explain`: also each account here and each candidate it covered, with its pacing and why it lost (`explain`).
 */
export async function run({ values, flags }, _cmd, deps = {}) {
  // Inside a T3 thread, its project is the one a review round or launch from it runs in (--project wins).
  const threadId = callingT3ThreadId(deps.env ?? process.env) ?? undefined;
  validatePickFlags({
    difficulty: values.difficulty,
    role: values.role,
    minSession: values["min-session"],
    long: Boolean(flags.long),
    short: Boolean(flags.short),
    settings: deps.settings,
  });
  const worker = deps.worker ?? (deps.readUsage && deps.readWorkingThreads ? null : workerFor(values.bot));
  const picked = await resolveAutoPick(worker, {
    difficulty: values.difficulty,
    role: values.role,
    minSession: values["min-session"],
    long: Boolean(flags.long),
    short: Boolean(flags.short),
    force: Boolean(flags.force),
    project: values.project,
    threadId,
    now: deps.now,
    settings: deps.settings,
    readUsage: deps.readUsage,
    readLoad: deps.readWorkingThreads,
    explain: Boolean(flags.explain),
  });
  return flags.compact ? compactPick(picked) : { ok: true, ...picked };
}
