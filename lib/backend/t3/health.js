import { readServerRuntime as defaultReadServerRuntime } from "./config.js";

/** How long a ping waits for T3 to answer. */
export const PING_TIMEOUT_MS = 3_000;

/**
 * Whether T3's server is up (the setup page's status view): any HTTP response means it runs (no key is
 * sent, so a 401 counts); a refused connection or no answer within `timeoutMs` means not; no runtime
 * file means T3 is not installed on this machine.
 * @param {{ timeoutMs?: number }} [options]
 * @param {{ readServerRuntime?: Function, fetch?: Function }} [deps]
 * @returns {Promise<{ label: "T3", reachable: boolean, status?: number, error?: "timeout" | "unreachable" | "not-installed" }>}
 */
export async function pingServer({ timeoutMs = PING_TIMEOUT_MS } = {}, deps = {}) {
  const readRuntime = deps.readServerRuntime ?? defaultReadServerRuntime;
  const fetchFn = deps.fetch ?? fetch;
  let rt;
  try {
    rt = readRuntime();
  } catch {
    return { label: "T3", reachable: false, error: "not-installed" };
  }
  try {
    const res = await fetchFn(`${rt.baseUrl}/api/orchestration/shell`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
      headers: { Accept: "application/json" },
    });
    return { label: "T3", reachable: true, status: res.status };
  } catch (e) {
    return { label: "T3", reachable: false, error: e?.name === "TimeoutError" ? "timeout" : "unreachable" };
  }
}
