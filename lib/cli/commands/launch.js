// Over 400 lines: one linear launch flow (option checks, auto-pick, idempotency key, worktree prep, backend launch, recording).
import { existsSync } from "node:fs";
import path from "node:path";
import { resolveAttachments } from "../../attachment-download.js";
import { summarizeAttachments } from "../../attachment-files.js";
import { fail } from "../output.js";
import { withPreparedWorktree } from "../../worktree/prepared.js";
import { assertWorktreeOnBranch } from "../../worktree/git-runner.js";
import { prNumber, readPromptForCommand, resolveRuntimeMode } from "../flag-values.js";
import { FALLBACK_RUNTIME_MODE } from "../../backend/default.js";
import { projectRoot } from "../../worktree/thread-worktree.js";
import { recreateMissingWorktree } from "../../worktree/recreate.js";
import { listThreads, upsertThread } from "../../state/thread-store.js";
import { pathsEqual } from "../../worktree/paths.js";
import { consumeWorktreeClaim } from "../../state/worktree-claims.js";
import { parseTimeoutSec } from "../../timeouts.js";
import { expandHome } from "../../paths.js";
import { botTitle, titleNameFor } from "../../thread-title.js";
import { botDisplayName } from "../../state/bots.js";
import { beginWait, recordSentMessage } from "../../state/sent-log.js";
import { parsePauseAt, resolvePauseAt } from "../../usage/pause/policy.js";
import { isAutoModel, parseMinSession, resolvePickConfig, validateAutoLaunchOptions } from "../../usage/pick-config.js";
import { resolveAutoPick } from "../../usage/pick.js";
import {
  buildAutoHoldReason,
  checkExplicitLaunchFloor,
  earliestResetStartAt,
  enqueueHeldLaunch,
} from "../../usage/held-launches.js";
import { readNotifyConfig } from "../../state/notify-config.js";
import { readSettings } from "../../state/settings.js";
import { parseGroupName } from "../../wake/group.js";
import {
  adoptLaunch,
  attachmentsDigest,
  claimKey,
  commandDigest,
  launchRunningError,
  failKey,
  finishKey,
  launchIntent,
  noteKey,
  parseCommandKey,
  recordLaunch,
  unfinishedKeyError,
} from "../../state/command-keys.js";
import { WAIT_MARK_SLACK_MS, recordCreatedThread, waitAndRecord, workerFor } from "../helpers.js";
import { SET_DEFAULT_HINT, defaultInstanceFor } from "../default-instance.js";

/**
 * The error a launch retry gets when the attempt it repeats (`entry`: one with its key, or one without a key it adopts)
 * may have made its thread without a result kept: the thread to look at, else the title to look for.
 */
function unsureLaunchError(bot, key, title, entry) {
  const made = entry.threadId;
  const which = entry.anon ? `A launch of the same title and prompt without a key (since ${entry.at})` : "The first attempt";
  return unfinishedKeyError(
    key,
    made
      ? `${which} made thread ${made}, but did not finish recording it: run thread --bot ${bot} --thread ${made} --any-thread to look at it before launching again with a new key.`
      : `${which} did not finish. Run threads --bot ${bot} and look for "${title}" before launching again with a new key.`,
  );
}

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
  const project = values.project;
  let instanceId = values.instance;
  /** Where an instance that was left out came from (`default`, `recent`, or `auto`), for the output. */
  let instanceFrom = null;
  let model = values.model;
  let effort = values.effort;
  let picked = null;
  const worker = workerFor(bot);
  const { required = [], optional = [] } = await worker.turns.launchOptions();
  const needed = ["bot", ...required, "model", "title"];
  // A backend's own launch flags: only the backends that take one (t3 takes none).
  if (flags["remote-control"] && !optional.includes("remote-control")) {
    fail(`--remote-control is not an option of the "${worker.backend}" backend`);
  }
  const autoModel = isAutoModel(values.model);
  let autoDifficulty = null;
  let autoFloor = null;
  // As given (a title must be more than blanks); the backend checks what the values name.
  let missing = needed.filter((name) => (name === "title" ? !values.title?.trim() : !values[name]));
  if (autoModel) {
    // `--model auto` fills --instance (when left out), --model and --effort from usage pacing after checking --key replay.
    const rest = missing.filter((name) => name !== "instance");
    if (rest.length) {
      fail(`launch requires ${needed.map((name) => `--${name}`).join(" ")}`);
    }
    const validated = validateAutoLaunchOptions({
      difficulty: values.difficulty,
      role: values.role,
      minSession: values["min-session"],
      long: Boolean(flags.long),
      short: Boolean(flags.short),
      settings: deps.settings,
    });
    autoDifficulty = validated.difficulty;
    autoFloor = validated.floor;
    missing = [];
  } else if (missing.length === 1 && missing[0] === "instance") {
    // Only a missing --instance (with the rest given) is looked up: any other gap is the usage error as ever.
    const known = await defaultInstanceFor(worker, { bot, project });
    if (known) {
      instanceId = known.instance;
      instanceFrom = known.from;
      missing.length = 0;
    }
  }
  if (missing.length) {
    fail(`launch requires ${needed.map((name) => `--${name}`).join(" ")}${missing.includes("instance") ? ` (${SET_DEFAULT_HINT})` : ""}`);
  }
  const title = botTitle(titleNameFor(bot, botDisplayName(bot)), values.title);
  const promptText = readPromptForCommand(values, "launch");
  // Checked before anything is created (worktree, branch, thread): a bad path fails the command.
  const { specs: attachments, cleanup } = await resolveAttachments(lists.attach);
  downloads.cleanup = cleanup;
  // Explicit model launches validate up front; `--model auto` validates after `--key` replay so a retry still replays if usage shifted.
  let modelSelection = null;
  let modelWarnings = null;
  if (!autoModel) {
    const validation = await worker.models.validate({ instanceId, model, effort });
    modelSelection = validation.modelSelection;
    modelWarnings = validation.warnings;
  }
  // Null when --runtime is left out: the backend's default (T3: its own settings' default runtime mode).
  const runtimeMode = resolveRuntimeMode(values, flags);
  // Low-usage pause threshold for this thread (null = off even if the bot has a default).
  const pauseAt = values["pause-at"] !== undefined ? parsePauseAt(values["pause-at"]) : undefined;
  const explicitMinSession = !autoModel && values["min-session"] !== undefined ? parseMinSession(values["min-session"]) : null;
  // Its wake group (lib/wake/group.js): checked before anything is created.
  const group = values.group !== undefined ? parseGroupName(values.group) : undefined;
  const key = values.key !== undefined ? parseCommandKey(values.key) : null;
  if (flags.local && flags.worktree) {
    fail("use only one of --local or --worktree");
  }
  if (flags["skip-lfs"] && !(flags.worktree && !values["worktree-path"] && (values["repo-path"] || project))) {
    fail("--skip-lfs needs --worktree with --repo-path or --project (grokbot-dispatcher prepares that worktree without LFS content)");
  }
  if (values["worktree-path"] && values["repo-path"]) {
    fail("use only one of --worktree-path (a worktree you prepared) or --repo-path (grokbot-dispatcher prepares one)");
  }
  if (values.base !== undefined) {
    if (values["worktree-path"]) fail("--base can't be used with --worktree-path: that worktree is used as it is");
    if (!flags.worktree && !values.branch) fail("--base needs --branch with --local (or --worktree --repo-path)");
  }
  // `--pr <n>`: the worktree's branch (default pr-<n>) starts from that pull request's head (lib/worktree/upstream.js).
  const pr = values.pr !== undefined ? prNumber(values.pr, "launch --pr") : null;
  if (pr !== null && (!flags.worktree || values["worktree-path"] || values.base !== undefined)) {
    throw new Error("--pr needs --worktree (with --repo-path, or the project's folder) and no --worktree-path or --base: it bases the worktree on the pull request's head");
  }

  // Checked before a --key is claimed (a usage error must not leave it claimed). Without --repo-path, a worktree is
  // made in the project's folder (looked up below, once the backend is connected).
  if (values["worktree-path"] && !values.branch) {
    throw new Error("--worktree-path needs --branch (the branch checked out there)");
  }
  if (flags.worktree && !(values["worktree-path"] && values.branch) && !values["repo-path"] && !project) {
    fail("--worktree requires --repo-path (or --project), or both --worktree-path and --branch");
  }
  // With --key, a retry of a launch whose reply was lost gets the first one's output (`replayed: true`), before any
  // worktree is prepared (lib/state/command-keys.js). That first launch may have had no key: every launch is kept with
  // its intent (title, prompt, attachments), and a new key adopts a launch without one that has the same intent.
  const attachmentsSum = attachmentsDigest(attachments);
  const intent = launchIntent(values.title, promptText, attachmentsSum);
  let digest = null;
  /** The name a launch without --key is kept under (recordLaunch), so a retry with a key can find it. */
  let anon = null;
  if (key) {
    // Every flag that shapes the thread: a retry with any of them changed is refused, not replayed.
    digest = commandDigest("launch", {
      project: project ?? null,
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
      pauseAt: pauseAt === undefined ? "default" : pauseAt,
      group: group ?? null,
      // Only when given: a key claimed before --keep-open existed still matches its retry.
      ...(flags["keep-open"] ? { keepOpen: true } : {}),
      attachments: attachmentsSum,
    });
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
          ...(pauseAt !== undefined ? { pauseAt } : {}),
          ...(group ? { group } : {}),
          ...(flags["keep-open"] ? { keepOpen: true } : {}),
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
    // Explicit model launch: check relevant windows against the thread's effective pause-at floor (and any --min-session)
    // so a thread never starts under its floor and gets paused right away. Never blocks if usage cannot be read.
    const settings = deps.settings ?? readSettings();
    const notifyConfig = deps.readNotifyConfig ? deps.readNotifyConfig() : readNotifyConfig();
    const effectivePauseAt = resolvePauseAt(
      { bot, ...(pauseAt !== undefined ? { pauseAt } : {}) },
      notifyConfig,
      settings,
    );
    if (effectivePauseAt !== null || explicitMinSession !== null) {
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
          floor: effectivePauseAt,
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

  let worktreeInfo = null;
  /** A --worktree-path whose folder was gone, made again (lib/worktree/recreate.js). */
  let worktreeRecreated = null;
  /** Set once grokbot-dispatcher made or switched a worktree, so a failure before the thread exists names it. */
  let preparedWorktree = null;
  /** What grokbot-dispatcher did to the branch (worktree prepared, or project checkout switched). */
  let checkout = null;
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
          worktreeRecreated = recreateMissingWorktree({ worktreePath: wtPath, branch: values.branch, candidates: root ? [root] : [], onlyRegistered: !known });
        }
        // T3 records the branch with the thread, so the tree must really be on it; checked before T3 is asked anything.
        assertWorktreeOnBranch(wtPath, values.branch);
        worktreeInfo = { path: wtPath, branch: values.branch };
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
      workspace: flags.worktree
        ? { type: "worktree", path: worktreeInfo?.path, branch: worktreeInfo?.branch }
        : { type: "local", ...(values.branch ? { branch: values.branch, base: values.base } : {}) },
      prompt: promptText,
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
  let waitSec = null;
  if (flags.wait) {
    try {
      waitSec = parseTimeoutSec(values.timeout);
      beginWait(bot, launched.threadId, Date.now() + waitSec * 1000 + WAIT_MARK_SLACK_MS);
    } catch (e) {
      waitSec = null;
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
      ...(pauseAt !== undefined ? { pauseAt } : {}),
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

  const launchWarnings = [...(modelWarnings ?? []), ...(launched.warnings ?? []), ...(recoveredLaunchWarning ? [recoveredLaunchWarning] : [])];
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
    ...(pauseAt !== undefined ? { pauseAt } : {}),
    ...(group ? { group } : {}),
    ...(flags["keep-open"] ? { keepOpen: true } : {}),
    ...(worktreeInfo?.skipLfs ? { skipLfs: true } : {}),
    ...(checkout ? { checkout } : {}),
    ...(worktreeRecreated ? { worktreeRecreated } : {}),
    ...(launched.attachments.length ? { attachments: summarizeAttachments(launched.attachments) } : {}),
    // The mode the thread runs in (`runtimeFrom`: --runtime, T3's settings or the fallback), as the provider runs it.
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
