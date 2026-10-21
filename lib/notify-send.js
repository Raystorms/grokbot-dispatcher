import { findBotConfig } from "./notify-config.js";

export const DEFAULT_RETRY_DELAYS_MS = [2000, 5000, 15000];

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * POST one notify payload to a bot's routine webhook.
 * @returns {Promise<{ ok: boolean, status?: number, attempts: number, permanent?: boolean, error?: string }>}
 *   `permanent` is true for a non-retryable HTTP rejection (e.g. 401/404): do not resend that state.
 */
export async function postNotify(entry, payload, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = deps.timeoutMs ?? 15_000;
  let attempts = 0;
  let last = { ok: false, attempts: 0, error: "not attempted" };
  for (let i = 0; i <= delays.length; i++) {
    attempts++;
    try {
      const res = await fetchImpl(entry.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", [entry.header]: entry.key },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return { ok: true, status: res.status, attempts };
      last = { ok: false, status: res.status, attempts, error: `HTTP ${res.status}` };
      if (!isRetryableStatus(res.status)) return { ...last, permanent: true };
    } catch (e) {
      last = { ok: false, attempts, error: e?.name === "TimeoutError" ? "timeout" : "network error" };
    }
    if (i < delays.length) await sleep(delays[i]);
  }
  return last;
}

export function makeConfiguredCheck(config) {
  return (bot) => Boolean(findBotConfig(config, bot));
}
