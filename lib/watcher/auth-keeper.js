/**
 * The watcher's hold on the worker side's credentials (t3: the shared API key, which lasts 30 days). It asks
 * the backend to renew them every AUTH_CHECK_MS (`auth.renew`, which replaces them only when they expire
 * soon), keeps `status.auth` for `watch --status`, and tells every configured bot when the credentials are
 * failing: their renewal failed (`renew-failed`, the old ones still work until `expiresAt`) or the backend
 * refuses them (`refused`: no wake can go out until they are fixed). Backend-neutral: it knows the contract's
 * codes only (`auth-required`, `auth-renew-failed`).
 */
import { redactedError, redactStrict } from "../redact.js";
import { answerField } from "../notify-send.js";
import { AUTH_STATUS, wakeReason } from "../wake/statuses.js";
import { toWake } from "../wake/format.js";

/** How often the credentials are checked (and renewed when they expire soon). */
export const AUTH_CHECK_MS = 60 * 60_000;
/** An unchanged problem is told to the bots again at most this often. */
export const AUTH_ALERT_REPEAT_MS = 12 * 60 * 60_000;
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
 * Sends an `auth-failing` wake to every bot in notify.json, through its connector. `canSend()` false (a
 * successor owns the watcher) stops it; a dry run logs the payloads instead.
 */
export function makeAuthAlert({ readConfig, deliver, log, dryRun = false, canSend = () => true, isoNow = () => new Date().toISOString() }) {
  return async ({ problem, error, expiresAt }) => {
    const at = isoNow();
    const bots = readConfig()?.bots ?? {};
    for (const [bot, entry] of Object.entries(bots)) {
      const payload = buildAuthWakePayload({ bot, problem, error, expiresAt, at });
      if (dryRun) {
        log("notify-dry-run", { payload });
        continue;
      }
      if (!canSend()) return;
      const res = await deliver(entry, toWake(payload));
      log(res?.ok ? "auth-wake-sent" : "auth-wake-failed", {
        bot,
        problem,
        attempts: res?.attempts,
        ...(res?.status !== undefined ? { status: res.status } : {}),
        ...(res?.ok ? {} : { error: res?.error ?? "delivery failed", ...answerField(res) }),
      });
    }
  };
}

/**
 * @param {object} opts
 * @param {() => Promise<{ renewed, expiresAt, renewAt, lastRenewAt, warnings? }>} [opts.renew] the backend's
 *   `auth.renew` (left out: the backend can't renew; refusals are still told)
 * @param {(event: string, fields?: object) => void} opts.log
 * @param {(auth: { problem, error, expiresAt }) => Promise<void>} opts.alert see makeAuthAlert
 * @param {() => void} [opts.onChange] the status changed (write it out)
 */
export function createAuthKeeper({
  renew,
  log,
  alert,
  onChange = () => {},
  now = Date.now,
  later = (ms, fn) => setTimeout(fn, ms),
  cancel = (t) => clearTimeout(t),
  checkMs = AUTH_CHECK_MS,
  repeatMs = AUTH_ALERT_REPEAT_MS,
}) {
  const state = { expiresAt: null, renewAt: null, lastRenewAt: null, lastCheckAt: null, problem: null, lastError: null };
  let lastAlertAt = null;
  let checking = null;
  let timer = null;
  let stopped = false;

  const iso = () => new Date(now()).toISOString();

  /** A problem (kept until it is resolved; `refused` outranks `renew-failed`); the bots hear of it. */
  function raise(kind, error) {
    const problem = state.problem === "refused" ? "refused" : kind;
    const changed = state.problem !== problem;
    state.problem = problem;
    state.lastError = error;
    if (changed) log("auth-problem", { problem, error });
    const t = now();
    if (changed || lastAlertAt === null || t - lastAlertAt >= repeatMs) {
      lastAlertAt = t;
      Promise.resolve()
        .then(() => alert({ problem, error, expiresAt: state.expiresAt }))
        .catch((e) => log("auth-wake-failed", { error: e?.message ?? String(e) }));
    }
    onChange();
  }

  function resolve(kinds) {
    if (!kinds.includes(state.problem)) return;
    log("auth-recovered", { problem: state.problem });
    state.problem = null;
    state.lastError = null;
    lastAlertAt = null;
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
        resolve(["renew-failed"]);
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
      if (state.problem !== "refused") return;
      resolve(["refused"]);
      check();
    },
  };
}
