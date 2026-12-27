/**
 * The watcher's side of held launches (lib/state/held-launch-store.js): periodically (and on a timer
 * set to the earliest `expectedStartAt`) checks held launches whose relevant usage window has
 * reset, starts them automatically with no bot involvement, and delivers one non-pooling
 * informational `held-launch` wake to the bot when the launch starts or fails to start.
 * Modeled on lib/watcher/merge-watch.js.
 */
import { MODEL_TOGGLES, modelToggles, toggleName } from "../model-toggles.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { BACKEND_ENV } from "../backend/index.js";
import { envName, withoutCallingT3Thread } from "../env.js";
import { redactedError, redactSecrets } from "../redact.js";
import { answerField } from "../notify-send.js";
import { toWake } from "../wake/format.js";
import { HELD_LAUNCH_STATUS, wakeReason } from "../wake/statuses.js";
import { findBotConfig } from "../state/notify-config.js";
import { BIN_PATH } from "./supervisor.js";
import { singleFlight } from "./single-flight.js";
import { MAX_TIMER_MS } from "./core/constants.js";
import { autoPickGate, explicitFloorGate } from "../usage/launch-gate.js";
import {
  heldLaunchWakeDelivered,
  heldLaunchWakeFailed,
  markHeldLaunchWake,
  readHeldLaunches,
  updateHeldLaunch,
} from "../state/held-launch-store.js";
import { resolveAutoPick } from "../usage/pick.js";

const HELD_LAUNCH_PASS_MS = 30_000;
const HELD_LAUNCH_CLI_TIMEOUT_MS = 180_000;

/** Stable idempotency key for a held launch so a watcher restart never creates a duplicate thread. */
export function heldLaunchCommandKey(holdId) {
  return `held:${String(holdId).replace(/[^A-Za-z0-9._:-]/g, "_")}`.slice(0, 100);
}

/**
 * Run `grokbot-dispatcher launch` in a child process (no `lib/cli/` import in `lib/watcher/`),
 * pinned to the hold's backend and working directory and keyed by `held:<holdId>` for idempotency.
 * `parentThreadId`: the T3 thread the launch was held from, set as the child's T3CODE_THREAD_ID (the watcher's own,
 * from whatever shell started it, never passes on), so the thread still takes that thread's runtime mode.
 */
export function spawnHeldLaunch(parsed, _cmd, { prepicked, backend, cwd, parentThreadId = null, binPath = BIN_PATH, env: baseEnv = process.env } = {}) {
  const v = { ...parsed.values };
  // --keep-pause: forced past its floor, which the watcher found clear, but with the pause thresholds it was held with.
  const f = { ...parsed.flags, force: true, "keep-pause": true };
  const argv = [binPath, "launch"];
  const prompt = v.prompt ?? "";
  delete v.prompt;
  if (prepicked) {
    v.instance = prepicked.instance;
    v.model = prepicked.model;
    if (!v.effort && prepicked.effort) v.effort = prepicked.effort;
    delete v.difficulty;
  }
  for (const [k, val] of Object.entries(v)) {
    if (val !== undefined && val !== null) argv.push(`--${k}`, String(val));
  }
  argv.push("--prompt", "-");
  for (const [k, on] of Object.entries(f)) {
    if (MODEL_TOGGLES.includes(k)) argv.push(`--${toggleName(k, on)}`);
    else if (on) argv.push(`--${k}`);
  }
  for (const att of parsed.lists?.attach ?? []) argv.push("--attach", att);
  const childEnv = { ...withoutCallingT3Thread(baseEnv), ...(backend ? { [BACKEND_ENV]: backend } : {}) };
  if (parentThreadId) {
    // Held from a T3 thread: launched as from it, even by a watcher a dispatched session started (its
    // GROKBOT_DISPATCHER_THREAD would hide the thread: callingT3ThreadId).
    delete childEnv[envName("THREAD")];
    childEnv.T3CODE_THREAD_ID = parentThreadId;
  }
  const childCwd = typeof cwd === "string" && cwd && existsSync(cwd) ? cwd : undefined;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
      ...(childCwd ? { cwd: childCwd } : {}),
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("held launch CLI timed out"));
    }, HELD_LAUNCH_CLI_TIMEOUT_MS);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = JSON.parse(stdout.trim());
      } catch {
        /* non-JSON */
      }
      if (code === 0 && json?.ok) {
        resolve({
          ...json,
          ...(prepicked ? { instance: prepicked.instance, model: prepicked.model, ...(prepicked.effort ? { effort: prepicked.effort } : {}), reason: prepicked.reason } : {}),
        });
      } else {
        reject(new Error(json?.error ?? (stderr.trim() || `launch exited with code ${code}`)));
      }
    });
    child.stdin.end(prompt, "utf8");
  });
}

/** Reconstruct `launch.run` parsed args from a stored held launch entry (with a stable `--key`). */
export function parsedForHeld(entry) {
  const a = entry.launchArgs ?? {};
  const values = {
    bot: entry.bot,
    title: entry.title,
    prompt: entry.prompt,
    key: heldLaunchCommandKey(entry.id),
    ...(a.project ? { project: a.project } : {}),
    ...(a.instance ? { instance: a.instance } : {}),
    ...(a.model ? { model: a.model } : {}),
    ...(a.difficulty !== undefined ? { difficulty: String(a.difficulty) } : {}),
    ...(a.minSession !== undefined ? { "min-session": String(a.minSession) } : {}),
    ...(a.effort ? { effort: a.effort } : {}),
    ...(a.runtimeMode ? { runtime: a.runtimeMode } : {}),
    ...(a.branch ? { branch: a.branch } : {}),
    ...(a.base ? { base: a.base } : {}),
    ...(a.pr !== undefined && a.pr !== null ? { pr: String(a.pr) } : {}),
    ...(a.repoPath ? { "repo-path": a.repoPath } : {}),
    ...(a.worktreePath ? { "worktree-path": a.worktreePath } : {}),
    // As `<n>left`: a threshold above 50 was given that way, and a plain one would be refused on the replay.
    ...(a.pauseAt !== undefined ? { "pause-at": a.pauseAt === null ? "off" : `${a.pauseAt}left` } : {}),
    ...(a.pauseAtWeekly !== undefined ? { "pause-at-weekly": a.pauseAtWeekly === null ? "off" : `${a.pauseAtWeekly}left` } : {}),
    ...(a.group ? { group: a.group } : {}),
    // Held before --review existed: its prompt was written without the review loop, so none is added.
    ...(a.review ? { review: a.review } : a.reviewDefault ? {} : { review: "off" }),
  };
  const flags = {
    force: true,
    // A forced launch with no threshold given runs with no pause (--force alone means that): this one keeps them.
    "keep-pause": true,
    ...(a.long ? { long: true } : {}),
    ...(a.short ? { short: true } : {}),
    ...(a.allowFullAccess ? { "allow-full-access": true } : {}),
    ...(a.local ? { local: true } : {}),
    ...(a.worktree ? { worktree: true } : {}),
    ...(a.skipLfs ? { "skip-lfs": true } : {}),
    ...(a.remoteControl ? { "remote-control": true } : {}),
    ...modelToggles(a),
    ...(a.keepOpen ? { "keep-open": true } : {}),
  };
  const lists = {
    attach: Array.isArray(entry.attachments) ? [...entry.attachments] : [],
  };
  return { positional: ["launch"], values, flags, lists };
}

/**
 * @param {object} opts
 * @param {Function} opts.log
 * @param {() => boolean} opts.canSend
 * @param {() => object} opts.readConfig
 * @param {() => object} [opts.readSettings]
 * @param {Function} opts.deliver
 * @param {(opts: { bot?: string, backend?: string }) => object} opts.openWorker
 * @param {Function} [opts.launchRun]
 * @param {number} [opts.everyMs]
 * @param {(ms: number, fn: () => void) => void} [opts.later]
 * @param {() => number} [opts.now]
 */
export function createHeldLaunchWatch(
  {
    log,
    canSend,
    readConfig,
    readSettings = () => ({}),
    deliver,
    openWorker,
    launchRun = spawnHeldLaunch,
    everyMs = HELD_LAUNCH_PASS_MS,
    later = (ms, fn) => setTimeout(fn, ms),
    now = () => Date.now(),
  },
  deps = {},
) {
  let scheduledAt = null;
  const isoNow = () => new Date(now()).toISOString();

  function scheduleWakeAt(dueMs) {
    if (!Number.isFinite(dueMs) || dueMs <= now()) return;
    if (scheduledAt !== null && scheduledAt <= dueMs) return;
    scheduledAt = dueMs;
    const delay = Math.min(Math.max(50, dueMs - now() + 50), MAX_TIMER_MS);
    later(delay, () => {
      scheduledAt = null;
      pass();
    });
  }

  async function deliverHeldWake(entry) {
    const payload = entry.wakePayload;
    const target = findBotConfig(readConfig(), entry.bot);
    if (!canSend()) return;
    let res;
    try {
      res = target
        ? await deliver(target, toWake(payload))
        : { ok: false, permanent: true, error: "the bot has no webhook set (notify.json)" };
    } catch (e) {
      res = { ok: false, permanent: false, error: redactedError(e) };
    }
    const fields = { bot: entry.bot, holdId: entry.id, outcome: payload?.heldLaunch?.outcome ?? "unknown" };
    if (res?.ok) {
      heldLaunchWakeDelivered(entry.id, deps);
      log("held-launch-wake-sent", { ...fields, attempts: res.attempts });
    } else {
      const dropped = heldLaunchWakeFailed(entry.id, { permanent: Boolean(res?.permanent) }, deps);
      log("held-launch-wake-failed", { ...fields, error: redactSecrets(String(res?.error ?? "delivery failed")), ...answerField(res), dropped });
    }
  }

  async function checkAndStart(entry) {
    const expectedMs = Date.parse(entry.expectedStartAt ?? "");
    if (!entry.resolvedPick && Number.isFinite(expectedMs) && expectedMs > now()) {
      scheduleWakeAt(expectedMs);
      return;
    }

    const settings = readSettings();
    const worker = openWorker({ bot: entry.bot, backend: entry.backend });
    const a = entry.launchArgs ?? {};
    let prepicked = entry.resolvedPick ?? null;

    /** Still under its floor: the hold's new reason and start time, and a timer for it. */
    const stillHeld = ({ blockedBy, expectedStartAt, reason }) => {
      updateHeldLaunch(entry.id, (cur) => ({ ...cur, blockedBy, expectedStartAt, reason }), deps);
      if (expectedStartAt) scheduleWakeAt(Date.parse(expectedStartAt));
    };

    if (a.autoModel && !prepicked) {
      let gate;
      try {
        gate = await autoPickGate({
          pick: () =>
            resolveAutoPick(worker, {
              difficulty: a.difficulty,
              minSession: a.minSession,
              long: Boolean(a.long),
              short: Boolean(a.short),
              instance: a.instance,
              project: a.project,
              now,
              settings,
              readUsage: deps.readUsage,
              readLoad: deps.readWorkingThreads,
            }),
          difficulty: a.difficulty,
        });
      } catch (e) {
        return failHeld(entry, e);
      }
      if (gate.hold) return stillHeld(gate.hold);
      prepicked = gate.picked;
      // Persist the chosen candidate before invoking launch so a restart replays the exact same --key digest.
      updateHeldLaunch(entry.id, (cur) => ({ ...cur, resolvedPick: prepicked }), deps);
    } else if (!a.autoModel && worker?.supports?.("usage")) {
      const gate = await explicitFloorGate({
        bot: entry.bot,
        ownPause: {
          ...(a.pauseAt !== undefined ? { pauseAt: a.pauseAt } : {}),
          ...(a.pauseAtWeekly !== undefined ? { pauseAtWeekly: a.pauseAtWeekly } : {}),
        },
        notifyConfig: readConfig(),
        settings,
        minSession: a.minSession ?? null,
        readUsage: () => (deps.readUsage ? deps.readUsage() : worker.usage.read()),
        instances: [a.floorInstance, a.instance, entry.backend],
        model: a.model,
        now,
      });
      if (gate.hold) return stillHeld(gate.hold);
    }

    if (!canSend()) return;
    let launched;
    try {
      launched = await launchRun(parsedForHeld(entry), "launch", {
        ...(prepicked ? { prepicked } : {}),
        backend: entry.backend,
        cwd: entry.cwd,
        ...(entry.parentThreadId ? { parentThreadId: entry.parentThreadId } : {}),
        settings,
      });
    } catch (e) {
      await failHeld(entry, e);
      return;
    }

    // Launch succeeded: persist the `started` wake separately so a delivery error never overwrites it with `failed`.
    const startedAt = isoNow();
    const payload = {
      bot: entry.bot,
      threadId: launched.threadId ?? null,
      title: entry.title,
      projectId: launched.projectId ?? a.project ?? null,
      status: HELD_LAUNCH_STATUS,
      reason: wakeReason(HELD_LAUNCH_STATUS),
      at: startedAt,
      heldLaunch: {
        outcome: "started",
        holdId: entry.id,
        heldAt: entry.createdAt,
        startedAt,
        instance: launched.instance ?? a.instance ?? a.floorInstance ?? null,
        model: launched.model ?? a.model ?? null,
        ...(launched.effort ? { effort: launched.effort } : {}),
        ...modelToggles(launched),
        ...(launched.reason ? { pickReason: launched.reason } : {}),
      },
    };
    log("held-launch-started", { bot: entry.bot, holdId: entry.id, threadId: launched.threadId ?? null });
    const updated = markHeldLaunchWake(entry.id, payload, deps);
    if (updated) await deliverHeldWake(updated);
  }

  async function failHeld(entry, err) {
    const failedAt = isoNow();
    const error = redactedError(err);
    const payload = {
      bot: entry.bot,
      threadId: null,
      title: entry.title,
      projectId: entry.launchArgs?.project ?? null,
      status: HELD_LAUNCH_STATUS,
      reason: wakeReason(HELD_LAUNCH_STATUS),
      at: failedAt,
      heldLaunch: {
        outcome: "failed",
        holdId: entry.id,
        heldAt: entry.createdAt,
        failedAt,
        error,
      },
    };
    log("held-launch-failed", { bot: entry.bot, holdId: entry.id, error });
    const updated = markHeldLaunchWake(entry.id, payload, deps);
    if (updated) await deliverHeldWake(updated);
  }

  const passes = singleFlight(async () => {
    let entries;
    try {
      entries = Object.values(readHeldLaunches(deps));
    } catch (e) {
      log("held-launches-read-failed", { error: redactedError(e) });
      return;
    }
    for (const entry of entries) {
      if (!canSend()) return;
      try {
        if (entry.state === "wake") await deliverHeldWake(entry);
        else if (entry.state === "held") await checkAndStart(entry);
      } catch (e) {
        log("held-launch-pass-failed", { holdId: entry?.id ?? null, error: redactedError(e) });
      }
    }
  });
  const pass = passes.run;

  return {
    pass,
    busy: passes.busy,
    start() {
      const tick = () => pass().finally(() => later(everyMs, tick));
      tick();
    },
  };
}
