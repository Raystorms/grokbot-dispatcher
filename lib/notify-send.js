import { findBotConfig } from "./state/notify-config.js";
import { connectorType, getNotifier, unknownConnectorError } from "./notifiers/index.js";
import { toWake } from "./wake/format.js";

export const DEFAULT_RETRY_DELAYS_MS = [2000, 5000, 15000];

/**
 * Deliver one wake through the bot's connector (lib/notifiers/), with the short retries every
 * connector gets: a retryable failure is tried again after each of `retryDelaysMs`. Never throws.
 * @param {object} entry the bot's normalized notify.json entry
 * @param {{ version: number, payload: object }} wake (lib/wake/format.js)
 * @returns {Promise<{ ok: boolean, status?: number, attempts: number, permanent?: boolean, error?: string }>}
 *   `permanent` is true for a non-retryable failure (e.g. HTTP 401/404, an unknown connector): do not resend that state.
 */
export async function deliverWake(entry, wake, deps = {}) {
  const notifier = entry?.error ? null : getNotifier(connectorType(entry));
  if (!notifier) return { ok: false, attempts: 0, permanent: true, error: entry?.error ?? unknownConnectorError(entry) };
  if (!notifier.wakeVersions.includes(wake?.version)) {
    return { ok: false, attempts: 0, permanent: true, error: `connector "${notifier.type}" does not read wake format v${wake?.version}` };
  }
  const delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let last = { ok: false, attempts: 0, error: "not attempted" };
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
    last = { ok: false, ...status, attempts, error: res?.error ?? "delivery failed" };
    if (!res?.retryable) return { ...last, permanent: true };
    if (i < delays.length) await sleep(delays[i]);
  }
  return last;
}

/** A built payload, delivered as a wake in the current format. */
export function postNotify(entry, payload, deps = {}) {
  return deliverWake(entry, toWake(payload), deps);
}

export function makeConfiguredCheck(config) {
  return (bot) => Boolean(findBotConfig(config, bot));
}
