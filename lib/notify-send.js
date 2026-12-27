import { sleep as defaultSleep } from "./timeouts.js";
import { connectorType, getNotifier, unknownConnectorError } from "./notifiers/index.js";

/** What the server answered, from deliverWake's result, as a field of an output or log line; nothing when there is none. */
export const answerField = (res) => (res?.responseBody ? { responseBody: res.responseBody } : {});

const DEFAULT_RETRY_DELAYS_MS = [2000, 5000, 15000];

/**
 * Deliver one wake through the bot's connector (lib/notifiers/), with the short retries every
 * connector gets: a retryable failure is tried again after each of `retryDelaysMs`. Never throws.
 * `deps.atMostOnce`: when the connector does not deduplicate retries (`!notifier.dedupesRetries`), do not
 * retry an uncertain failure (timeout or network error with no HTTP status), because the POST may already
 * have landed. `deps.shouldStop`: stops sleeping/retrying once cooperative stop is requested.
 * @param {object} entry the bot's normalized notify.json entry
 * @param {{ version: number, payload: object }} wake (lib/wake/format.js)
 * @returns {Promise<{ ok: boolean, status?: number, attempts: number, permanent?: boolean, uncertain?: boolean, error?: string, responseBody?: string }>}
 *   `permanent` is true for a non-retryable failure (e.g. HTTP 401/404, an unknown connector): do not resend that state.
 *   `uncertain` is true when at least one attempt ended in a timeout or network error with no HTTP status.
 */
/** Sleep up to `ms`, waking early (within 100 ms) once `shouldStop()` becomes true so cooperative stop doesn't get killed. */
async function waitRetry(ms, sleep, shouldStop) {
  if (!shouldStop) return sleep(ms);
  let left = ms;
  while (left > 0) {
    if (shouldStop()) return;
    const step = Math.min(left, 100);
    await sleep(step);
    left -= step;
  }
}

export async function deliverWake(entry, wake, deps = {}) {
  const notifier = entry?.error ? null : getNotifier(connectorType(entry));
  if (!notifier) return { ok: false, attempts: 0, permanent: true, error: entry?.error ?? unknownConnectorError(entry) };
  if (!notifier.wakeVersions.includes(wake?.version)) {
    return { ok: false, attempts: 0, permanent: true, error: `connector "${notifier.type}" does not read wake format v${wake?.version}` };
  }
  const delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? defaultSleep;
  const atMostOnce = Boolean(deps.atMostOnce);
  const dedupes = Boolean(notifier.dedupesRetries);
  const shouldStop = typeof deps.shouldStop === "function" ? deps.shouldStop : null;
  let last = { ok: false, attempts: 0, error: "not attempted" };
  let hadUncertain = false;
  for (let i = 0; i <= delays.length; i++) {
    const attempts = i + 1;
    let res;
    try {
      res = await notifier.deliver(wake, entry, deps);
    } catch {
      // A connector bug: its message may carry config, so only this goes to the log.
      res = { ok: false, retryable: true, error: "connector error" };
    }
    const status = res?.status !== undefined ? { status: res.status } : {};
    if (res?.ok) return { ok: true, ...status, attempts };
    const attemptUncertain = res?.status === undefined && Boolean(res?.retryable);
    if (attemptUncertain) hadUncertain = true;
    last = { ok: false, ...status, attempts, error: res?.error ?? "delivery failed", ...answerField(res), ...(atMostOnce && hadUncertain ? { uncertain: true } : {}) };
    if (!res?.retryable) return { ...last, permanent: true };
    if (atMostOnce && !dedupes && attemptUncertain) return last;
    if (shouldStop?.()) return last;
    if (i < delays.length) await waitRetry(delays[i], sleep, shouldStop);
    if (shouldStop?.()) return last;
  }
  return last;
}

