/**
 * The watcher's hold on the worker side's credentials (t3: the shared API key, which lasts 30 days). It asks
 * the backend to renew them every AUTH_CHECK_MS (`auth.renew`, which replaces them only when they expire
 * soon), keeps `status.auth` for `watch --status`, and tells a bot when the credentials are failing: their
 * renewal failed (`renew-failed`, the old ones still work until `expiresAt`) or the backend refuses them
 * (`refused`: no wake can go out until they are fixed). Every bot shares them and one fix is enough, so one bot
 * is told, once: not again on each retry, nor after a watcher restart (`told` is kept in the lane's state
 * file), only when `renew-failed` turns into `refused`, or when it fails again after it was fixed.
 * Backend-neutral: it knows the contract's codes only (`auth-required`, `auth-renew-failed`).
 */
import { redactedError, redactStrict } from "../redact.js";
import { answerField } from "../notify-send.js";
import { AUTH_STATUS, wakeReason } from "../wake/statuses.js";
import { toWake } from "../wake/format.js";

/** How often the credentials are checked (and renewed when they expire soon). */
export const AUTH_CHECK_MS = 60 * 60_000;
/** What a bot (or the user) runs to fix it. */
const AUTH_FIX = "grokbot-dispatcher auth --renew";

const AUTH_CODES = new Set(["auth-required", "auth-renew-failed"]);

/** A request failed because the worker side refuses the credentials (and renewing them didn't help). */
const isAuthError = (e) => AUTH_CODES.has(e?.code);

/** The `auth-failing` wake for one bot (about no thread). The error is redacted as wake text. */
function buildAuthWakePayload({ bot, problem, error, expiresAt = null, at }) {
  return {
    bot,
    threadId: null,
    title: null,
    projectId: null,
    status: AUTH_STATUS,
    reason: wakeReason(AUTH_STATUS),
    at,
    auth: { problem, error: redactStrict(String(error ?? "")).slice(0, 500), expiresAt, fix: AUTH_FIX },
  };
}

/**
 * Sends one `auth-failing` wake: to the first bot in notify.json whose connector delivers it. `canSend()` false
 * (a successor owns the watcher) stops it; a dry run logs the first bot's payload instead. Resolves to whether a
 * bot was told.
 */
export function makeAuthAlert({ readConfig, deliver, log, dryRun = false, canSend = () => true, isoNow = () => new Date().toISOString() }) {
  return async ({ problem, error, expiresAt }) => {
    const at = isoNow();
    const bots = readConfig()?.bots ?? {};
    for (const [bot, entry] of Object.entries(bots)) {
      const payload = buildAuthWakePayload({ bot, problem, error, expiresAt, at });
      if (dryRun) {
        log("notify-dry-run", { payload });
        return true;
      }
      if (!canSend()) return false;
      const res = await deliver(entry, toWake(payload));
      log(res?.ok ? "auth-wake-sent" : "auth-wake-failed", {
        bot,
        problem,
        attempts: res?.attempts,
        ...(res?.status !== undefined ? { status: res.status } : {}),
        ...(res?.ok ? {} : { error: res?.error ?? "delivery failed", ...answerField(res) }),
      });
      if (res?.ok) return true;
    }
    return false;
  };
}

/**
 * @param {object} opts
 * @param {() => Promise<{ renewed, expiresAt, renewAt, lastRenewAt, warnings? }>} [opts.renew] the backend's
 *   `auth.renew` (left out: the backend can't renew; refusals are still told)
 * @param {(event: string, fields?: object) => void} opts.log
 * @param {(auth: { problem, error, expiresAt }) => Promise<boolean>} opts.alert see makeAuthAlert
 * @param {"renew-failed" | "refused" | null} [opts.told] the problem a previous watcher told a bot of, not fixed yet
 * @param {(problem: "renew-failed" | "refused" | null) => void} [opts.saveTold] keep `told` for the next watcher
 * @param {() => void} [opts.onChange] the status changed (write it out)
 */
export function createAuthKeeper({
  renew,
  log,
  alert,
  told = null,
  saveTold = () => {},
  onChange = () => {},
  now = Date.now,
  later = (ms, fn) => setTimeout(fn, ms),
  cancel = (t) => clearTimeout(t),
  checkMs = AUTH_CHECK_MS,
}) {
  const state = { expiresAt: null, renewAt: null, lastRenewAt: null, lastCheckAt: null, problem: null, lastError: null };
  /** The last try at telling a bot: { problem, at }; the same problem is not tried again within `checkMs`. */
  let lastTry = null;
  /** The problem of the newest wake still being delivered. */
  let sending = null;
  let checking = null;
  let timer = null;
  let stopped = false;

  const iso = () => new Date(now()).toISOString();

  function setTold(problem) {
    if (problem === told) return;
    told = problem;
    saveTold(problem);
  }

  /** A bot knows of this problem, or of the worse one. */
  const knows = (problem) => told === problem || told === "refused";

  /** Tell a bot of the problem, unless one knows. */
  async function tell(problem, error) {
    if (knows(problem) || sending === "refused") return;
    if (lastTry?.problem === problem && now() - lastTry.at < checkMs) return;
    lastTry = { problem, at: now() };
    sending = problem;
    try {
      const reached = await alert({ problem, error, expiresAt: state.expiresAt });
      // By the time it went out the problem may be fixed (null), or only the renewal may still fail.
      const left = state.problem === "refused" ? problem : state.problem;
      if (reached && left && !knows(left)) setTold(left);
    } catch (e) {
      log("auth-wake-failed", { error: e?.message ?? String(e) });
    } finally {
      if (sending === problem) sending = null;
    }
  }

  /** A problem (kept until it is resolved; `refused` outranks `renew-failed`). */
  function raise(kind, error) {
    const problem = state.problem === "refused" ? "refused" : kind;
    const changed = state.problem !== problem;
    state.problem = problem;
    state.lastError = error;
    if (changed) log("auth-problem", { problem, error });
    tell(problem, error);
    onChange();
  }

  function resolve(kind) {
    if (state.problem !== kind) return;
    log("auth-recovered", { problem: kind });
    state.problem = null;
    state.lastError = null;
    onChange();
  }

  /** Ask the backend to renew the credentials if they expire soon (one check at a time). */
  function check() {
    if (!renew) return Promise.resolve();
    if (checking) return checking;
    checking = (async () => {
      try {
        const r = await renew();
        state.lastCheckAt = iso();
        state.expiresAt = r?.expiresAt ?? null;
        state.renewAt = r?.renewAt ?? null;
        state.lastRenewAt = r?.lastRenewAt ?? null;
        if (r?.renewed) log("auth-renewed", { expiresAt: state.expiresAt });
        for (const w of r?.warnings ?? []) log("auth-renew-warning", { warning: w });
        // Renewed, or not due yet: a renewal failure is over (a refusal ends with a request that works).
        resolve("renew-failed");
        if (told !== "refused") setTold(null);
        onChange();
      } catch (e) {
        state.lastCheckAt = iso();
        if (typeof e?.expiresAt === "string") state.expiresAt = e.expiresAt;
        const error = redactedError(e);
        log("auth-renew-failed", { error });
        raise(e?.code === "auth-required" ? "refused" : "renew-failed", error);
      } finally {
        checking = null;
      }
    })();
    return checking;
  }

  return {
    /** For `watch --status`: { expiresAt, renewAt, lastRenewAt, lastCheckAt, problem, lastError }. */
    status: () => ({ ...state }),
    check,
    /** Check now, then every `checkMs`. */
    start() {
      const tick = () => {
        if (stopped) return;
        timer = later(checkMs, () => {
          check().finally(tick);
        });
      };
      check().finally(tick);
    },
    stop() {
      stopped = true;
      if (timer) cancel(timer);
    },
    /** A request failed: an auth error is a refusal (returns true); anything else is not about the credentials. */
    noteRequestFailed(e) {
      if (!isAuthError(e)) return false;
      raise("refused", redactedError(e));
      return true;
    },
    /** A request worked: a refusal is over (the credentials were fixed or renewed); read their new expiry. */
    noteRequestOk() {
      if (state.problem !== "refused" && told !== "refused") return;
      resolve("refused");
      // Whether the renewal works too is for the check to say; a refusal after this is a new one.
      if (told === "refused") setTold(renew ? "renew-failed" : null);
      check();
    },
  };
}
