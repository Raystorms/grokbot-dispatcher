// Over 400 lines: one linear launch flow (option checks, auto-pick, idempotency key, worktree prep, backend launch, recording).
import { existsSync } from "node:fs";
import path from "node:path";
import { resolveAttachments, validateAttachmentInputs } from "../../attachment-download.js";
import { summarizeAttachments } from "../../attachment-files.js";
import { withPreparedWorktree } from "../../worktree/prepared.js";
import { assertWorktreeOnBranch } from "../../worktree/git-runner.js";
import { FALLBACK_RUNTIME_MODE } from "../../backend/default.js";
import { projectRoot } from "../../worktree/thread-worktree.js";
import { recreateMissingWorktree } from "../../worktree/recreate.js";
import { checkWorktreeHasPullRequest } from "../../worktree/pr-checks.js";
import { lookupByPath } from "../../worktree/plan.js";
import { setWorktreeSkipLfs, skipLfsByPath } from "../../state/worktree-options.js";
import { listThreads, upsertThread } from "../../state/thread-store.js";
import { pathsEqual } from "../../worktree/paths.js";
import { consumeWorktreeClaim } from "../../state/worktree-claims.js";
import { expandHome } from "../../paths.js";
import { callingT3ThreadId } from "../../env.js";
import { botTitle, titleNameFor } from "../../thread-title.js";
import { botDisplayName } from "../../state/bots.js";
import { beginWait, recordSentMessage } from "../../state/sent-log.js";
import { parsePauseAt, pauseOn, resolvePauseThresholds } from "../../usage/pause/policy.js";
import { isAutoModel, parseMinSession, resolvePickConfig, validateAutoLaunchOptions } from "../../usage/pick-config.js";
import { pickReviewer, resolveAutoPick } from "../../usage/pick.js";
import { reviewWanted, withReviewLoop } from "../../usage/review.js";
import {
  buildAutoHoldReason,
  checkExplicitLaunchFloor,
  earliestResetStartAt,
} from "../../usage/launch-gate.js";
import { enqueueHeldLaunch } from "../../state/held-launch-store.js";
import { readNotifyConfig } from "../../state/notify-config.js";
import { readSettings } from "../../state/settings.js";
import { parseGroupName } from "../../wake/group.js";
import { redactedError } from "../../redact.js";
import {
  adoptLaunch,
  attachmentsDigest,
  claimKey,
  launchRunningError,
  failKey,
  finishKey,
  noteKey,
  recordLaunch,
} from "../../state/command-keys.js";
import { WAIT_MARK_SLACK_MS, recordCreatedThread, waitAndRecord, workerFor } from "../helpers.js";
import { buildLaunchKeySpec, checkLaunchFlags, launchProblemsError, makeProblem, modelErrorCheck, modelErrorFix, skipLfsUnusedWarning, unsureLaunchError } from "../launch-check.js";
import { runLaunchDryRun } from "../launch-dry-run.js";

/** The branch fields of a prepared worktree or a switched project checkout, for the launch output. */
function checkoutOf({ branch, base, baseSha, headSha, fastForwarded, baseIgnored, baseIgnoredReason, branchedLocally, note }) {
  return {
    branch,
    base,
    baseSha,
    headSha,
    fastForwarded,
    ...(baseIgnored ? { baseIgnored, baseIgnoredReason } : {}),
    // The repository has no origin remote: nothing was fetched, and the branch was made from local commits.
    ...(branchedLocally ? { branchedLocally, note } : {}),
  };
}

/**
 * `launch --bot <id> --model --title (--prompt | --prompt-file) ...` plus the options the backend needs
 * (`turns.launchOptions`; t3: --project --instance): a new thread with its first turn, titled
 * "<display name> · <title>" (the bot needs a display name: `--bot-name`, kept in bots.json). A `--instance` left out
 * is the project's default (`project instance`), else the instance of the bot's latest thread there
 * (lib/cli/default-instance.js); one given always wins.
 */
export async function run(parsed, _cmd, deps = {}) {
  // What `--attach <https:// URL>` downloaded is removed as soon as the thread is made, and whatever else happens.
  const downloads = { cleanup() {} };
  try {
    return await launch(parsed, downloads, deps);
  } finally {
    downloads.cleanup();
  }
}

async function launch({ values, flags, lists }, downloads, deps = {}) {
  const bot = values.bot;
  // The T3 thread running this launch, if any: without --runtime the new thread runs in its mode (a held launch passes
  // on the one it was held from).
  const parentThreadId = callingT3ThreadId(deps.env ?? process.env);
  const project = values.project;
  let model = values.model;
  let effort = values.effort;
  let picked = null;
  const dryRun = Boolean(flags["dry-run"]);
  const worker = workerFor(bot, { dryRun });

  const stage1 = await checkLaunchFlags({ worker, values, flags, lists, dryRun, settings: deps.settings });
  if (dryRun) {
    return runLaunchDryRun({
      worker,
      values,
      flags,
      lists,
      stage1,
      parentThreadId,
      releaseThreadId: deps?.releaseThreadId ?? null,
      precheckedWorktree: deps?.precheckedWorktree ?? null,
      skipWorktreeRecreate: Boolean(deps?.skipWorktreeRecreate),
      deps: {
        settings: deps.settings,
        ...(deps.resolveAutoPick ? { resolveAutoPick: deps.resolveAutoPick } : {}),
        ...(deps.resolveReviewer ? { resolveReviewer: deps.resolveReviewer } : {}),
      },
    });
  }

  let { instanceId, instanceFrom } = stage1;
  const { problems, missing, required, parsed } = stage1;
  const { autoModel, autoDifficulty, autoFloor, explicitMinSession } = parsed;
  // When required options are missing, fail with Stage 1 flag/usage problems without reading disk/manifest files
  // (keeps missing-option errors clean on unconfigured homes). Otherwise also validate bot name, attachments and
  // model/effort so all pre-launch problems are reported together in one call.
  if (missing.length) {
    throw launchProblemsError(problems);
  }

  let title = null;
  try {
    title = botTitle(titleNameFor(bot, botDisplayName(bot)), values.title);
  } catch (e) {
    problems.push(makeProblem("bot-name", e.message, e.hint ?? `Pass --bot-name <your display name> (with --bot ${bot}) so threads are titled with your name.`, { code: e.code }));
  }

  let attachments = [];
  let cleanup = () => {};
  if (problems.length) {
    // Already failing on flags/name: validate local paths and URL syntax without downloading anything.
    try {
      validateAttachmentInputs(lists.attach);
    } catch (e) {
      problems.push(makeProblem("attachments", e.message, "Fix or remove the invalid --attach path/URL."));
    }
  } else {
    try {
      const resolved = await resolveAttachments(lists.attach);
      attachments = resolved.specs;
      cleanup = resolved.cleanup;
      downloads.cleanup = cleanup;
    } catch (e) {
      problems.push(makeProblem("attachments", e.message, "Fix or remove the invalid --attach path/URL."));
    }
  }

  let modelSelection = null;
  let modelWarnings = null;
  if (!autoModel && model && (!required.includes("instance") || instanceId)) {
    try {
      const validation = await worker.models.validate({ instanceId, model, effort });
      modelSelection = validation.modelSelection;
      modelWarnings = validation.warnings;
    } catch (e) {
      problems.push(makeProblem(modelErrorCheck(e), redactedError(e), modelErrorFix(e, { instanceId, model }), { code: e.code }));
    }
  }

  if (problems.length) {
    throw launchProblemsError(problems);
  }

  const { promptText, runtimeMode, pauseAt, pauseAtWeekly, noPause, group, key, pr } = parsed;
  /**
   * The thread's own thresholds, as given (kept in its record, a held launch and the output): both off with --no-pause,
   * or with --force and none given (`noPause`: "flag" | "force", lib/cli/thread-pause.js launchNoPause).
   */
  const ownPause = { ...(pauseAt !== undefined ? { pauseAt } : {}), ...(pauseAtWeekly !== undefined ? { pauseAtWeekly } : {}) };
  // With --key, a retry of a launch whose reply was lost gets the first one's output (`replayed: true`), before any
  // worktree is prepared (lib/state/command-keys.js). That first launch may have had no key: every launch is kept with
  // its intent (title, prompt, attachments), and a new key adopts a launch without one that has the same intent.
  const attachmentsSum = attachmentsDigest(attachments);
  const { intent, digest: computedDigest } = buildLaunchKeySpec({ values, flags, parsed, attachmentsSum });
  let digest = null;
  /** The name a launch without --key is kept under (recordLaunch), so a retry with a key can find it. */
  let anon = null;
  if (key) {
    digest = computedDigest;
    const claim = claimKey({ bot, key, command: "launch", digest, intent });
    if (claim.replay) return { ...claim.replay, replayed: true };
    if (claim.waiting) throw launchRunningError(key, claim.waiting);
    if (claim.unsure) throw unsureLaunchError(bot, key, title, claim.unsure);
  } else {
    // Kept only so a retry with a key can adopt it: a launch never fails for want of that record.
    try {
      anon = recordLaunch({ bot, intent });
    } catch {
      anon = null;
    }
  }
  /** Notes this launch's progress under its key (or its record without one, whose writes never fail the launch). */
  const track = (fn) => {
    if (key) return fn(key);
    if (!anon) return undefined;
    try {
      return fn(anon);
    } catch {
      return undefined;
    }
  };
  /** A failure before the thread exists frees the key; one after the request went out leaves the retry to look. */
  const keyFailed = (e) => track((k) => failKey(bot, k, e));

  const resolveHeldPath = (p) => (p ? path.resolve(expandHome(p)) : undefined);
  const resolveHeldAttach = (raw) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(String(raw)) ? raw : path.resolve(expandHome(raw)));

  const holdLaunch = ({ reason, blockedBy, expectedStartAt, extraOut = {} }) => {
    const heldRecord = (deps.enqueueHeldLaunch ?? enqueueHeldLaunch)(
      {
        bot,
        backend: worker.backend,
        cwd: process.cwd(),
        ...(parentThreadId ? { parentThreadId } : {}),
        title: values.title.trim(),
        prompt: promptText,
        attachments: Array.isArray(lists.attach) ? lists.attach.map(resolveHeldAttach) : [],
        launchArgs: {
          autoModel,
          ...(project ? { project } : {}),
          ...(autoModel ? (values.instance ? { instance: values.instance } : {}) : instanceId ? { instance: instanceId } : {}),
          ...(!autoModel && (modelSelection?.instanceId ?? instanceId ?? worker.backend)
            ? { floorInstance: modelSelection?.instanceId ?? instanceId ?? worker.backend }
            : {}),
          model: autoModel ? "auto" : modelSelection.model,
          ...(autoDifficulty !== null ? { difficulty: autoDifficulty } : {}),
          ...(values["min-session"] !== undefined ? { minSession: parseMinSession(values["min-session"]) } : {}),
          ...(flags.long ? { long: true } : {}),
          ...(flags.short ? { short: true } : {}),
          ...(effort ? { effort } : {}),
          ...(runtimeMode ? { runtimeMode } : {}),
          ...(flags["allow-full-access"] ? { allowFullAccess: true } : {}),
          ...(flags.local ? { local: true } : {}),
          ...(flags.worktree ? { worktree: true } : {}),
          ...(values.branch ? { branch: values.branch } : {}),
          ...(values.base ? { base: values.base } : {}),
          ...(pr !== null ? { pr } : {}),
          ...(values["repo-path"] ? { repoPath: resolveHeldPath(values["repo-path"]) } : {}),
          ...(values["worktree-path"] ? { worktreePath: resolveHeldPath(values["worktree-path"]) } : {}),
          ...(flags["skip-lfs"] ? { skipLfs: true } : {}),
          ...(flags["remote-control"] ? { remoteControl: true } : {}),
          ...ownPause,
          ...(group ? { group } : {}),
          ...(flags["keep-open"] ? { keepOpen: true } : {}),
          // `reviewDefault`: no --review given, so the default applies when it starts (an entry held before --review existed has neither: off).
          ...(parsed.review ? { review: parsed.review } : { reviewDefault: true }),
        },
        blockedBy,
        reason,
        expectedStartAt,
      },
      deps,
    );
    const heldOut = {
      ok: true,
      held: true,
      holdId: heldRecord.id,
      bot,
      title,
      ...extraOut,
      reason,
      blockedBy,
      expectedStartAt,
      ...(flags.wait ? { warnings: ["--wait ignored while launch is held; a held-launch wake will be sent when it starts"] } : {}),
    };
    track((k) => finishKey(bot, k, { ...heldOut }));
    return heldOut;
  };

  // New `--model auto` launch (not a replay): run usage-paced selection and validate before creating worktrees or threads.
  if (autoModel) {
    try {
      picked =
        deps.prepicked ??
        (await resolveAutoPick(worker, {
          difficulty: autoDifficulty,
          minSession: values["min-session"],
          long: Boolean(flags.long),
          short: Boolean(flags.short),
          instance: values.instance,
          force: Boolean(flags.force),
          now: deps.now,
          settings: deps.settings,
          readUsage: deps.readUsage,
          readLoad: deps.readWorkingThreads,
        }));
    } catch (e) {
      if (!flags.force && e?.code === "no-eligible-candidate" && e.details?.belowFloor?.length) {
        const blockedBy = e.details.belowFloor;
        const expectedStartAt = earliestResetStartAt(blockedBy);
        const reason = buildAutoHoldReason({ difficulty: autoDifficulty, floor: autoFloor, blockedBy, expectedStartAt });
        return holdLaunch({ reason, blockedBy, expectedStartAt, extraOut: { difficulty: autoDifficulty, floor: autoFloor } });
      }
      keyFailed(e);
      throw e;
    }
    try {
      if (!instanceId) {
        instanceId = picked.instance;
        instanceFrom = "auto";
      }
      model = picked.model;
      if (effort === undefined && picked.effort) effort = picked.effort;
      const validation = await worker.models.validate({ instanceId, model, effort });
      modelSelection = validation.modelSelection;
      modelWarnings = validation.warnings;
    } catch (e) {
      keyFailed(e);
      throw e;
    }
  } else if (!flags.force && (deps.readUsage || worker.supports?.("usage"))) {
    // Explicit model launch: check relevant windows against the thread's effective pause thresholds, the 5-hour one
    // (and any --min-session) on the 5-hour window and the weekly one on the weekly window,
    // so a thread never starts under its floor and gets paused right away. Never blocks if usage cannot be read.
    const settings = deps.settings ?? readSettings();
    const notifyConfig = deps.readNotifyConfig ? deps.readNotifyConfig() : readNotifyConfig();
    const effectivePause = resolvePauseThresholds({ bot, ...ownPause }, notifyConfig, settings);
    if (pauseOn(effectivePause) || explicitMinSession !== null) {
      let summary = null;
      try {
        summary = await (deps.readUsage ? deps.readUsage() : worker.usage.read());
      } catch {
        summary = null;
      }
      if (summary) {
        const floorInstance = modelSelection?.instanceId ?? instanceId ?? worker.backend;
        const check = checkExplicitLaunchFloor({
          accounts: summary.accounts ?? [],
          instanceId: floorInstance,
          model: modelSelection.model,
          floor: effectivePause,
          minSession: explicitMinSession,
          nowMs: deps.now ? deps.now() : Date.now(),
          config: resolvePickConfig(settings),
        });
        if (!check.ok) {
          return holdLaunch({
            reason: check.reason,
            blockedBy: check.blockedBy,
            expectedStartAt: check.expectedStartAt,
            extraOut: {
              ...(floorInstance ? { instance: floorInstance } : {}),
              model: modelSelection.model,
              ...(effort ? { effort } : {}),
            },
          });
        }
      }
    }
  }

  // The review loop (lib/usage/review.js): this machine's reviewer (pickReviewer), appended to the prompt. Never fails the launch.
  const reviewer = reviewWanted(parsed.review, { values, flags })
    ? await pickReviewer(worker, {
        settings: deps.settings,
        now: deps.now,
        readUsage: deps.readUsage,
        readLoad: deps.readWorkingThreads,
        ...(deps.resolveReviewer ? { resolve: deps.resolveReviewer } : {}),
      })
    : null;

  let worktreeInfo = null;
  /** A --worktree-path whose folder was gone, made again (lib/worktree/recreate.js). */
  let worktreeRecreated = null;
  /** Set once grokbot-dispatcher made or switched a worktree, so a failure before the thread exists names it. */
  let preparedWorktree = null;
  /** What grokbot-dispatcher did to the branch (worktree prepared, or project checkout switched). */
  let checkout = null;
  /** What using a --worktree-path as it is left out (a --skip-lfs it had no use for). */
  const worktreeWarnings = [];
  if (flags.worktree) {
    try {
      if (values["worktree-path"] && values.branch) {
        const wtPath = expandHome(values["worktree-path"]);
        // A worktree a cleanup removed is made again there, on its branch (lib/worktree/recreate.js): one git still
        // has registered, or one of the bot's threads worked in. Any other missing path (a typo) is never created.
        // The project's folder is only asked for a path a thread vouches for: otherwise T3 isn't asked anything yet.
        if (!existsSync(wtPath)) {
          const known = listThreads({ bot }).some((r) => r.worktreePath && pathsEqual(r.worktreePath, wtPath));
          let root = null;
          if (known) {
            await worker.connect();
            root = await projectRoot(worker, project);
          }
          worktreeRecreated = recreateMissingWorktree({ worktreePath: wtPath, branch: values.branch, candidates: root ? [root] : [], onlyRegistered: !known, skipLfs: Boolean(flags["skip-lfs"]) });
          // Made again with or without LFS content: its record says which (an old skip-LFS mark would be wrong now).
          if (worktreeRecreated) setWorktreeSkipLfs(bot, worktreeRecreated.path, Boolean(flags["skip-lfs"]));
        }
        // T3 records the branch with the thread, so the tree must really be on it; checked before T3 is asked anything.
        assertWorktreeOnBranch(wtPath, values.branch);
        // Used as it is: with --pr it must already have the pull request's head (worktree-not-on-pr otherwise).
        let prHead = null;
        try {
          prHead = pr !== null ? checkWorktreeHasPullRequest({ worktreePath: wtPath, pr }) : null;
        } catch (e) {
          // Made again just now, before the check: kept, and named.
          if (worktreeRecreated) e.message += ` (the worktree ${worktreeRecreated.path} was made again on ${worktreeRecreated.branch} before this check, and is kept)`;
          throw e;
        }
        const skipLfs = flags["skip-lfs"] ? Boolean(worktreeRecreated) || Boolean(lookupByPath(skipLfsByPath(bot), wtPath)) : false;
        if (flags["skip-lfs"] && !skipLfs) worktreeWarnings.push(skipLfsUnusedWarning(wtPath));
        worktreeInfo = { path: wtPath, branch: values.branch, ...(skipLfs ? { skipLfs } : {}) };
        if (prHead) checkout = { branch: values.branch, pr: { number: prHead.number, from: prHead.from, headSha: prHead.headSha } };
      } else {
        await worker.connect();
        const repoPath = values["repo-path"] ?? (await projectRoot(worker, project));
        if (!repoPath) {
          throw Object.assign(new Error(`--worktree needs --repo-path: the project "${project}" has no folder the ${worker.backend} backend knows`), {
            code: "worktree-missing",
            hint: "Pass --repo-path <the repository's folder>.",
          });
        }
        const wt = await worker.worktrees.prepare({
          botId: bot,
          repoPath,
          branch: values.branch,
          base: values.base,
          ...(pr !== null ? { pr } : {}),
          skipLfs: Boolean(flags["skip-lfs"]),
        });
        worktreeInfo = { path: wt.path, branch: wt.branch, skipLfs: Boolean(wt.skipLfs) };
        preparedWorktree = worktreeInfo;
        checkout = checkoutOf(wt);
        if (wt.pr) checkout.pr = wt.pr;
        if (wt.upstream) checkout.upstream = wt.upstream;
        if (wt.recreated) worktreeRecreated = { path: wt.path, branch: wt.branch, ...wt.recreated };
      }
    } catch (e) {
      keyFailed(e);
      throw e;
    }
  }

  let launched;
  let launchWaitError = null;
  try {
    await worker.connect();
  } catch (e) {
    keyFailed(e);
    throw preparedWorktree ? withPreparedWorktree(e, preparedWorktree) : e;
  }
  // Last, right before the thread is made: a launch without a key with the same intent that began, or finished, while
  // this one prepared or connected is adopted, not doubled. A failure here sent nothing.
  if (key) {
    let late;
    try {
      late = adoptLaunch({ bot, key, digest, intent });
      if (late.waiting) throw launchRunningError(key, late.waiting);
      if (late.unsure) throw unsureLaunchError(bot, key, title, late.unsure);
    } catch (e) {
      keyFailed(e);
      throw preparedWorktree ? withPreparedWorktree(e, preparedWorktree) : e;
    }
    if (late.replay) {
      return {
        ...late.replay,
        replayed: true,
        ...(preparedWorktree ? { unusedWorktree: { worktreePath: preparedWorktree.path, branch: preparedWorktree.branch } } : {}),
      };
    }
  }
  try {
    launched = await worker.turns.launch({
      project,
      title,
      modelSelection,
      runtimeMode,
      ...(parentThreadId ? { parentThreadId } : {}),
      workspace: flags.worktree
        ? { type: "worktree", path: worktreeInfo?.path, branch: worktreeInfo?.branch }
        : { type: "local", ...(values.branch ? { branch: values.branch, base: values.base } : {}) },
      prompt: reviewer ? withReviewLoop(promptText) : promptText,
      attachments,
      ...(flags["remote-control"] ? { remoteControl: true } : {}),
      // A launch whose answer is lost may still have made the thread on the worktree grokbot-dispatcher prepared.
      ...(preparedWorktree ? { recoverOnWorktree: preparedWorktree.path } : {}),
    });
  } catch (e) {
    keyFailed(e);
    if (!preparedWorktree) throw e;
    throw withPreparedWorktree(e, preparedWorktree);
  } finally {
    // Uploaded (or refused): the downloaded copies are not needed for the rest of the launch, which may wait for a turn.
    cleanup();
  }
  // The thread exists: noted, so a retry after a failure below (recording it, which exits) can name it.
  track((k) => noteKey(bot, k, { threadId: launched.threadId }));
  const recoveredLaunchWarning = launched.recovered?.warning ?? null;
  if (launched.checkout) checkout = checkoutOf({ branch: launched.branch, ...launched.checkout });
  // Before the thread is tracked, so the watcher can't wake the bot for the run it waits on.
  const waitSec = flags.wait ? parsed.waitSec : null;
  if (waitSec !== null) {
    try {
      beginWait(bot, launched.threadId, Date.now() + waitSec * 1000 + WAIT_MARK_SLACK_MS);
    } catch (e) {
      launchWaitError = e.message;
    }
  }
  recordCreatedThread(launched.threadId, "Launch", () => {
    upsertThread({
      bot,
      threadId: launched.threadId,
      backend: worker.backend,
      projectId: launched.projectId,
      projectTitle: launched.projectTitle,
      instanceId,
      model: modelSelection.model,
      workspace: flags.worktree ? "worktree" : "local",
      worktreePath: worktreeInfo?.path,
      branch: launched.branch,
      title,
      ...(typeof launched.session?.sessionId === "string" ? { sessionId: launched.session.sessionId } : {}),
      ...ownPause,
      ...(group ? { group } : {}),
      // The keep-open mark (lib/sessions/thread-actions.js keepOpenThread): the watcher unsettles it after its backend settles it.
      ...(flags["keep-open"] ? { keepOpen: true } : {}),
      createdAt: new Date().toISOString(),
    });
    recordSentMessage(bot, launched.threadId, launched.messageId);
  });
  if (worktreeInfo?.path) {
    try {
      consumeWorktreeClaim(bot, worktreeInfo.path);
    } catch {
      /* the claim expires on its own */
    }
  }

  const launchWarnings = [...(modelWarnings ?? []), ...worktreeWarnings, ...(launched.warnings ?? []), ...(recoveredLaunchWarning ? [recoveredLaunchWarning] : [])];
  const launchOut = {
    ok: true,
    threadId: launched.threadId,
    resumed: launched.resumed,
    projectId: launched.projectId,
    workspaceStrategy: launched.workspaceStrategy,
    // An instance that was left out and filled in: which, and from where (`default`, `recent` or `auto`).
    ...(instanceFrom ? { instance: instanceId, instanceFrom } : picked ? { instance: instanceId } : {}),
    // Usage-paced pick (`--model auto --difficulty <1-5>`): the chosen model, effort, one-line reason and runner-up.
    ...(picked
      ? {
          model: modelSelection.model,
          ...(effort ? { effort } : {}),
          reason: picked.reason,
          pick: {
            difficulty: picked.difficulty,
            instance: picked.instance,
            model: picked.model,
            ...(picked.effort ? { effort: picked.effort } : {}),
            reason: picked.reason,
            ...(picked.forced ? { forced: true } : {}),
            ...(picked.tieBreak ? { tieBreak: picked.tieBreak } : {}),
            ...(typeof picked.workingThreads === "number" ? { workingThreads: picked.workingThreads } : {}),
            ...(picked.fallback ? { fallback: true } : {}),
            runnerUp: picked.runnerUp,
          },
        }
      : {}),
    // A CLI session: which one it is and the CLI's own command that opens it (`open`).
    ...(launched.session ? { session: launched.session } : {}),
    ...ownPause,
    ...(noPause ? { noPause } : {}),
    ...(group ? { group } : {}),
    ...(flags["keep-open"] ? { keepOpen: true } : {}),
    // The review loop appended to the prompt, and the reviewer it names.
    ...(reviewer ? { review: reviewer } : {}),
    ...(worktreeInfo?.skipLfs ? { skipLfs: true } : {}),
    ...(checkout ? { checkout } : {}),
    ...(worktreeRecreated ? { worktreeRecreated } : {}),
    ...(launched.attachments.length ? { attachments: summarizeAttachments(launched.attachments) } : {}),
    // The mode the thread runs in (`runtimeFrom`: --runtime, the launching thread's, T3's settings or the fallback), as the provider runs it.
    runtimeMode: launched.runtimeMode ?? runtimeMode ?? FALLBACK_RUNTIME_MODE,
    runtimeFrom: launched.runtimeFrom ?? (runtimeMode ? "flag" : "default"),
    ...(recoveredLaunchWarning ? { recoveredFromLostReply: true } : {}),
    ...(launchWarnings.length ? { warnings: launchWarnings } : {}),
  };
  // What a retry with the same key gets back (without the `--wait` turn: a replay never waits).
  track((k) => finishKey(bot, k, { ...launchOut }));
  if (launchWaitError) {
    launchOut.wait = { ok: false, error: launchWaitError };
  } else if (waitSec !== null) {
    try {
      launchOut.turn = await waitAndRecord(worker, launched.threadId, waitSec);
    } catch (e) {
      launchOut.wait = { ok: false, error: e.message };
    }
  }
  return launchOut;
}
