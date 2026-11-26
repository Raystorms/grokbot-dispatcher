// Over 400 lines: launch's flag tables and checkLaunchFlags, which checks every flag in one pass and gathers each
// problem into one usage error, with the helpers that word those problems and their fixes.
import { existsSync } from "node:fs";
import { expandHome } from "../../paths.js";
import { findProject } from "../../projects-match.js";
import { redactSecrets } from "../../redact.js";
import { commandDigest, launchIntent, parseCommandKey, unfinishedKeyError } from "../../state/command-keys.js";
import { parseTimeoutSec } from "../../timeouts.js";
import { parsePauseAt } from "../../usage/pause/policy.js";
import { launchNoPause } from "../thread-pause.js";
import { isAutoModel, parseMinSession, validateAutoLaunchOptions } from "../../usage/pick-config.js";
import { parseGroupName } from "../../wake/group.js";
import { parseReviewFlag } from "../../usage/review.js";
import { currentBranch, isValidBranchName } from "../../worktree/git-runner.js";
import { defaultInstanceFor, SET_DEFAULT_HINT } from "../default-instance.js";
import { prNumber, readPromptForCommand, resolveRuntimeMode } from "../flag-values.js";
import { KNOWN_ERROR_CODES } from "../output.js";

/** Flags, value options and repeatable lists accepted by `launch`. */
export const KNOWN_LAUNCH_VALUES = new Set([
  "bot",
  "bot-name",
  "project",
  "instance",
  "model",
  "effort",
  "title",
  "prompt",
  "prompt-file",
  "runtime",
  "branch",
  "base",
  "pr",
  "repo-path",
  "worktree-path",
  "timeout",
  "pause-at",
  "pause-at-weekly",
  "group",
  "key",
  "difficulty",
  "role",
  "min-session",
  "review",
]);
export const KNOWN_LAUNCH_FLAGS = new Set([
  "local",
  "worktree",
  "allow-full-access",
  "skip-lfs",
  "wait",
  "keep-open",
  "remote-control",
  "dry-run",
  "long",
  "short",
  "force",
  "no-pause",
  "keep-pause",
]);
export const KNOWN_LAUNCH_LISTS = new Set(["attach"]);

const REASONING_FLAG_ALIASES = new Set(["thinking", "reasoning", "reasoning-effort", "thought-level", "thought_level"]);

/** `--skip-lfs` with a `--worktree-path` that is there and was made with its LFS content: used as it is. */
export function skipLfsUnusedWarning(wtPath) {
  return `--skip-lfs changed nothing: ${wtPath} is there and is used as it is, with its LFS content (only a worktree that is gone is made again without it)`;
}

/** Build one redacted problem entry with an actionable fix. */
export function makeProblem(check, error, fix, extra = {}) {
  const code = extra.code && KNOWN_ERROR_CODES.has(extra.code) ? extra.code : undefined;
  return {
    check,
    error: redactSecrets(String(error)),
    fix: redactSecrets(String(fix)),
    ...(code ? { code } : {}),
    ...(typeof extra.worktreePath === "string" ? { worktreePath: extra.worktreePath } : {}),
  };
}

/**
 * Convert collected launch problems into the Error a real `launch` throws:
 * - one problem keeps its exact error message and known code/hint (backwards compatible);
 * - multiple problems report all of them at once under `code: "launch-invalid"` with `details.problems`.
 */
export function launchProblemsError(problems) {
  if (problems.length === 1) {
    const p = problems[0];
    const err = new Error(p.error);
    if (p.code) {
      err.code = p.code;
      if (p.fix) err.hint = p.fix;
    }
    if (p.worktreePath) err.worktreePath = p.worktreePath;
    err.problems = problems;
    return err;
  }
  const err = new Error(problems.map((p) => p.error).join("\n"));
  err.code = "launch-invalid";
  err.details = { problems };
  err.problems = problems;
  return err;
}

/** Dry-run failure JSON object (`ok: false, dryRun: true, error, problems`, plus top-level code/hint on a single problem). */
export function dryRunFailure(problems, warnings = [], extra = {}) {
  const single = problems.length === 1 ? problems[0] : null;
  return {
    ok: false,
    dryRun: true,
    error: problems.map((p) => p.error).join("\n"),
    ...(single?.code ? { code: single.code } : {}),
    ...(single?.fix ? { hint: single.fix } : {}),
    ...(single?.worktreePath ? { worktreePath: single.worktreePath } : {}),
    problems,
    ...extra,
    ...(warnings.length ? { warnings } : {}),
  };
}

/** Match a `--project` value (id, title or workspaceRoot) against a backend's project list (shared with T3's resolveProject). */
export function matchProject(projects, projectRef) {
  return findProject(projects, projectRef);
}

/**
 * Shared idempotency key digest and intent for `launch` and `launch --dry-run`.
 * `attachmentsSum` is null when an attachment is an unfetched URL during dry-run.
 */
export function buildLaunchKeySpec({ values, flags, parsed, attachmentsSum }) {
  const { promptText, runtimeMode, pauseAt, pauseAtWeekly, noPause = null, group, pr, autoDifficulty = null, explicitMinSession = null } = parsed;
  const intent = attachmentsSum !== null && values.title && promptText != null ? launchIntent(values.title, promptText, attachmentsSum) : null;
  const digest =
    attachmentsSum !== null && values.title && promptText != null
      ? commandDigest("launch", {
          project: values.project ?? null,
          // As given, not as filled in from a default or auto-pick: a retry whose reply was lost must replay even if usage moved since.
          instanceId: values.instance ?? null,
          model: values.model,
          ...(autoDifficulty !== null
            ? {
                difficulty: autoDifficulty,
                ...(values["min-session"] !== undefined ? { minSession: values["min-session"] } : {}),
                ...(flags.long ? { long: true } : {}),
                ...(flags.short ? { short: true } : {}),
              }
            : explicitMinSession !== null
              ? { minSession: explicitMinSession }
              : {}),
          ...(flags.force ? { force: true } : {}),
          effort: values.effort ?? null,
          // As given: the display name it is decorated with may change between the attempts.
          title: values.title.trim(),
          prompt: promptText,
          workspace: flags.worktree ? "worktree" : "local",
          repoPath: values["repo-path"] ?? null,
          worktreePath: values["worktree-path"] ?? null,
          branch: values.branch ?? null,
          base: values.base ?? null,
          pr,
          skipLfs: Boolean(flags["skip-lfs"]),
          remoteControl: Boolean(flags["remote-control"]),
          runtimeMode: runtimeMode ?? null,
          // As given: --no-pause, or --force turning both off, gives none.
          pauseAt: noPause || pauseAt === undefined ? "default" : pauseAt,
          // Only when given: a key claimed before --pause-at-weekly existed still matches its retry.
          ...(!noPause && pauseAtWeekly !== undefined ? { pauseAtWeekly } : {}),
          // A bare --force that turned them off is marked, not --keep-pause: `--force --keep-pause` launches as a bare
          // --force did before, so a held launch's replay (which passes it) claimed then still matches its retry.
          ...(noPause ? { noPause: noPause === "flag" ? true : "force" } : {}),
          group: group ?? null,
          // Only when given: a key claimed before --keep-open existed still matches its retry.
          ...(flags["keep-open"] ? { keepOpen: true } : {}),
          ...(values.review !== undefined ? { review: String(values.review).trim().toLowerCase() } : {}),
          attachments: attachmentsSum,
        })
      : null;
  return { intent, digest };
}

/**
 * The error a launch retry gets when the attempt it repeats (`entry`: one with its key, or one without a key it adopts)
 * may have made its thread without a result kept: the thread to look at, else the title to look for.
 */
export function unsureLaunchError(bot, key, title, entry) {
  const made = entry.threadId;
  const which = entry.anon ? `A launch of the same title and prompt without a key (since ${entry.at})` : "The first attempt";
  return unfinishedKeyError(
    key,
    made
      ? `${which} made thread ${made}, but did not finish recording it: run thread --bot ${bot} --thread ${made} --any-thread to look at it before launching again with a new key.`
      : `${which} did not finish. Run threads --bot ${bot} and look for "${title}" before launching again with a new key.`,
  );
}

function promptFix(e) {
  if (e?.code === "prompt-not-utf8") return "Save the prompt file as UTF-8 (or UTF-16 with BOM).";
  if (e?.code === "prompt-empty") return "Provide non-empty prompt text with --prompt <text>, --prompt - (stdin), or --prompt-file <path>.";
  if (/batch step can't/.test(e?.message ?? "")) return "In a batch, pass the prompt with <<WORD or --prompt-file <path> instead of --prompt -.";
  if (/ENOENT|no such file/i.test(e?.message ?? "")) return "Pass an existing readable file to --prompt-file <path>.";
  return "Pass --prompt <text>, --prompt - (stdin), or --prompt-file <path>.";
}

function runtimeFix(values, e) {
  if (/without --allow-full-access/.test(e?.message ?? "")) {
    return "Add --allow-full-access to confirm full-access mode, or pick a narrower --runtime (e.g. auto).";
  }
  return `Pass --runtime approval-required | auto-accept-edits | auto | full-access (with --allow-full-access), or leave out --runtime for the default (got "${values.runtime}").`;
}

export function modelErrorCheck(e) {
  if (e?.check) return e.check;
  const m = String(e?.message ?? "");
  if (/effort/i.test(m)) return "effort";
  if (/instance|provider cache|manifest/i.test(m)) return "instance";
  return "model";
}

export function modelErrorFix(e, { instanceId, model }) {
  if (e?.fix) return e.fix;
  const m = String(e?.message ?? "");
  if (/does not support --effort/i.test(m)) return `Drop --effort (model "${model}" does not support it), or pick a model that does.`;
  const allowed = /allowed:\s*([^)]+)$|it has:\s*([^)]+)\)/i.exec(m);
  if (allowed) return `Pass one of --effort ${(allowed[1] ?? allowed[2]).trim()} (or drop --effort).`;
  if (/instance/i.test(m)) return "Pass a valid --instance <id> (or omit it if a project default is set).";
  return `Pick a supported --model for ${instanceId ? `instance "${instanceId}"` : "this backend"}.`;
}

/**
 * Collect all Stage 1 flag/option/format problems for `launch` (used by both real launch and `--dry-run`).
 * Runs default-instance lookup when `--instance` is missing and enough inputs are present.
 */
export async function checkLaunchFlags({ worker, values, flags, lists, dryRun = false, settings }) {
  const problems = [];
  const bot = values.bot;
  const project = values.project;
  let instanceId = values.instance;
  let instanceFrom = null;
  const { required = [], optional = [] } = await worker.turns.launchOptions();
  const needed = ["bot", ...required, "model", "title"];

  // 1. Unknown flags / value options / lists
  for (const [k, v] of Object.entries(values ?? {})) {
    if (v === undefined || KNOWN_LAUNCH_VALUES.has(k)) continue;
    const fix = REASONING_FLAG_ALIASES.has(k)
      ? `Remove --${k}; use --effort <level> to set a model's reasoning level.`
      : `Remove --${k}; run "grokbot-dispatcher help launch" to see valid flags.`;
    problems.push(makeProblem("flags", `Unknown launch option "--${k}"`, fix));
  }
  for (const [k, v] of Object.entries(flags ?? {})) {
    if (!v || KNOWN_LAUNCH_FLAGS.has(k)) continue;
    const fix = REASONING_FLAG_ALIASES.has(k)
      ? `Remove --${k}; use --effort <level> to set a model's reasoning level.`
      : `Remove --${k}; run "grokbot-dispatcher help launch" to see valid flags.`;
    problems.push(makeProblem("flags", `Unknown launch flag "--${k}"`, fix));
  }
  for (const [k, v] of Object.entries(lists ?? {})) {
    if (!v?.length || KNOWN_LAUNCH_LISTS.has(k)) continue;
    problems.push(makeProblem("flags", `Unknown launch option "--${k}"`, `Remove --${k}; run "grokbot-dispatcher help launch" to see valid flags.`));
  }

  // 2. Backend's own optional flags
  if (flags["remote-control"] && !optional.includes("remote-control")) {
    problems.push(makeProblem("backend", `--remote-control is not an option of the "${worker.backend}" backend`, "Remove --remote-control (it is only supported on backends such as claude)."));
  }

  // 3. Required options (+ default instance resolution, or --model auto)
  const autoModel = isAutoModel(values.model);
  let autoDifficulty = null;
  let autoFloor = null;
  let missing = needed.filter((name) => (name === "title" ? !values.title?.trim() : !values[name]));
  if (autoModel) {
    const rest = missing.filter((name) => name !== "instance");
    if (rest.length) {
      missing = rest;
    } else {
      missing = [];
      try {
        const validated = validateAutoLaunchOptions({
          difficulty: values.difficulty,
          role: values.role,
          minSession: values["min-session"],
          long: Boolean(flags.long),
          short: Boolean(flags.short),
          settings,
        });
        autoDifficulty = validated.difficulty;
        autoFloor = validated.floor;
      } catch (e) {
        problems.push(makeProblem("flags", e.message, "Pass --difficulty <1-5> with --model auto (and at most one of --long or --short).", { code: e.code }));
      }
    }
  } else {
    const canLookupInstance =
      required.includes("instance") &&
      !instanceId &&
      bot &&
      project &&
      (dryRun || (missing.length === 1 && missing[0] === "instance"));
    if (canLookupInstance) {
      const known = await defaultInstanceFor(worker, { bot, project });
      if (known) {
        instanceId = known.instance;
        instanceFrom = known.from;
        const idx = missing.indexOf("instance");
        if (idx >= 0) missing.splice(idx, 1);
      }
    }
  }
  if (missing.length) {
    const hint = missing.includes("instance") ? ` (${SET_DEFAULT_HINT})` : "";
    const fix = `Pass ${missing.map((n) => `--${n} <value>`).join(", ")}${missing.includes("instance") ? `, or set a project default with ${SET_DEFAULT_HINT}` : ""}.`;
    problems.push(makeProblem("required", `launch requires ${needed.map((n) => `--${n}`).join(" ")}${hint}`, fix));
  }

  // 4. Prompt
  let promptText = null;
  try {
    promptText = readPromptForCommand(values, "launch");
  } catch (e) {
    problems.push(makeProblem("prompt", e.message, promptFix(e), { code: e.code }));
  }

  // 5. Runtime, pause-at, group, key, timeout
  let runtimeMode = null;
  let runtimeValid = true;
  try {
    runtimeMode = resolveRuntimeMode(values, flags);
  } catch (e) {
    runtimeValid = false;
    problems.push(makeProblem("runtime", e.message, runtimeFix(values, e)));
  }

  let pauseAt;
  if (values["pause-at"] !== undefined) {
    try {
      pauseAt = parsePauseAt(values["pause-at"]);
    } catch (e) {
      problems.push(makeProblem("flags", e.message, "Pass a percent of usage LEFT from 1 to 99 (above 50 as <n>left, e.g. 80left), or --pause-at off.", { code: e.code }));
    }
  }
  let pauseAtWeekly;
  if (values["pause-at-weekly"] !== undefined) {
    try {
      pauseAtWeekly = parsePauseAt(values["pause-at-weekly"], "--pause-at-weekly");
    } catch (e) {
      problems.push(makeProblem("flags", e.message, "Pass a percent of usage LEFT from 1 to 99 (above 50 as <n>left, e.g. 80left), or --pause-at-weekly off.", { code: e.code }));
    }
  }
  // --no-pause, or --force with no threshold of its own: both off (lib/cli/thread-pause.js launchNoPause).
  let noPause = null;
  try {
    noPause = launchNoPause(values, flags);
  } catch (e) {
    problems.push(makeProblem("flags", e.message, "Pass --no-pause alone to run with no low-usage pause, or the thresholds you want with --pause-at / --pause-at-weekly."));
  }
  if (noPause) {
    pauseAt = null;
    pauseAtWeekly = null;
  }

  let explicitMinSession = null;
  if (!autoModel && values["min-session"] !== undefined) {
    try {
      explicitMinSession = parseMinSession(values["min-session"]);
    } catch (e) {
      problems.push(makeProblem("flags", e.message, "Pass a percent from 0 to 100 for --min-session.", { code: e.code }));
    }
  }

  let group;
  if (values.group !== undefined) {
    try {
      group = parseGroupName(values.group);
    } catch (e) {
      problems.push(makeProblem("flags", e.message, 'Pass a group name of 1-60 letters, digits, ".", "_" or "-".'));
    }
  }

  let key = null;
  if (values.key !== undefined) {
    try {
      key = parseCommandKey(values.key);
    } catch (e) {
      problems.push(makeProblem("flags", e.message, 'Pass a key of 1-100 letters, digits, ".", "_", ":" or "-".'));
    }
  }

  let review = null;
  try {
    review = parseReviewFlag(values.review);
  } catch (e) {
    problems.push(makeProblem("flags", e.message, "Pass --review auto (append the review loop with this machine's reviewer) or --review off."));
  }

  let waitSec = null;
  if (values.timeout !== undefined || flags.wait) {
    try {
      waitSec = parseTimeoutSec(values.timeout);
    } catch (e) {
      problems.push(makeProblem("flags", e.message, "Pass a positive timeout in seconds (e.g. --timeout 300)."));
    }
  }

  // 6. Workspace & branch flag combinations
  if (flags.local && flags.worktree) {
    problems.push(makeProblem("flags", "use only one of --local or --worktree", "Drop --local to run in a worktree, or drop --worktree to run in the project checkout."));
  }
  if (values["worktree-path"] && values["repo-path"]) {
    problems.push(makeProblem("flags", "use only one of --worktree-path (a worktree you prepared) or --repo-path (grokbot-dispatcher prepares one)", "Drop --repo-path to use --worktree-path as it is, or drop --worktree-path to let grokbot-dispatcher prepare a worktree from --repo-path."));
  }
  if (!flags.worktree && values["worktree-path"]) {
    problems.push(makeProblem("flags", "--worktree-path requires --worktree", "Add --worktree (with --branch <name>), or drop --worktree-path to launch in --local mode."));
  }
  if (!flags.worktree && values["repo-path"]) {
    problems.push(makeProblem("flags", "--repo-path requires --worktree", "Add --worktree so grokbot-dispatcher prepares a worktree from --repo-path, or drop --repo-path to launch in --local mode."));
  }
  if (values["worktree-path"] && !values.branch) {
    const wtPath = expandHome(values["worktree-path"]);
    const onBranch = existsSync(wtPath) ? currentBranch(wtPath) : null;
    const fix = onBranch
      ? `Pass --branch ${onBranch} (the branch currently checked out in ${values["worktree-path"]}).`
      : `Pass --branch <name> matching the branch checked out in ${values["worktree-path"]}, or use --repo-path instead of --worktree-path.`;
    problems.push(makeProblem("flags", "--worktree-path needs --branch (the branch checked out there)", fix));
  }
  // With --worktree-path, --skip-lfs only matters when that folder is gone and is made again (without LFS content);
  // one that is there is used as it is (a warning says so when it has its LFS content).
  if (flags["skip-lfs"] && !(flags.worktree && (values["repo-path"] || project || values["worktree-path"]))) {
    problems.push(makeProblem("flags", "--skip-lfs needs --worktree with --repo-path, --project or --worktree-path (grokbot-dispatcher prepares that worktree without LFS content)", "Add --worktree with --repo-path <repo> (or --project), or drop --skip-lfs."));
  }
  if (values.base !== undefined) {
    if (values["worktree-path"]) {
      problems.push(makeProblem("flags", "--base can't be used with --worktree-path: that worktree is used as it is", `Drop --base to use --worktree-path as it is, or replace --worktree-path with --repo-path <repo> --base ${values.base}.`));
    } else if (!flags.worktree && !values.branch) {
      problems.push(makeProblem("flags", "--base needs --branch with --local (or --worktree --repo-path)", "Add --branch <name> (with --local), or use --worktree --repo-path <repo>, or drop --base."));
    }
  }
  let pr = null;
  let prValid = true;
  if (values.pr !== undefined) {
    try {
      pr = prNumber(values.pr, "launch --pr");
    } catch (e) {
      prValid = false;
      problems.push(makeProblem("flags", e.message, "Pass a positive pull request number, e.g. --pr 42."));
    }
    // With --worktree-path, that worktree must already have the pull request's head (checked when it is used:
    // lib/worktree/pr-checks.js checkWorktreeHasPullRequest).
    if (pr !== null && !flags.worktree) {
      problems.push(makeProblem("flags", "--pr needs --worktree: it bases the thread's worktree on the pull request's head", `Add --worktree (with --repo-path <repo>, or the project's folder; or --worktree-path <a worktree at that head> --branch <name>), or drop --pr ${pr}.`));
    } else if (pr !== null && values.base !== undefined && !values["worktree-path"]) {
      problems.push(makeProblem("flags", "use only one of --pr or --base: the pull request's head is the worktree's base", `Drop --base to start from pull request #${pr}'s head, or drop --pr to start from --base ${values.base}.`));
    }
  }
  if (flags.worktree && !values["worktree-path"] && !values["repo-path"] && !project) {
    problems.push(makeProblem("flags", "--worktree requires --repo-path (or --project), or both --worktree-path and --branch", "Pass --repo-path <repo> (or --project <project>), or pass both --worktree-path <path> and --branch <name>."));
  }
  let branchValid = true;
  if (values.branch !== undefined && !isValidBranchName(values.branch)) {
    branchValid = false;
    problems.push(
      makeProblem(
        "branch",
        `Invalid branch name "${values.branch}" (git check-ref-format --branch rejected it)`,
        'Pass a valid git branch name (no "..", spaces, control characters, or leading "-").',
        { code: "invalid-branch" },
      ),
    );
  }

  return {
    problems,
    missing,
    required,
    instanceId,
    instanceFrom,
    parsed: { promptText, runtimeMode, runtimeValid, pauseAt, pauseAtWeekly, noPause, group, key, pr, prValid, waitSec, branchValid, autoModel, autoDifficulty, autoFloor, explicitMinSession, review },
  };
}
