import { existsSync, readFileSync } from "node:fs";
import { readServerRuntime as defaultReadServerRuntime } from "./config.js";
import { verifyToken } from "./client.js";
import { parseTokenFileText } from "./token-file.js";
import { sharedTokenPath, t3UserdataDir } from "../../paths.js";
import { withTimeout } from "../../timeouts.js";

/** How long a status check waits for T3 to answer (each of its two requests). */
export const STATUS_TIMEOUT_MS = 3_000;

const LABEL = "T3 Code";

/**
 * Whether the t3 backend can be used (the backend status, lib/backend/status.js): `{ label, state, hint?, detail? }`.
 * - `not-installed`: no T3 user data folder (~/.t3/userdata) on this machine;
 * - `unreachable`: T3 isn't running (no runtime file), or its server doesn't answer within `timeoutMs`;
 * - `needs-login`: T3 answers but refuses the shared API key, or the key file is damaged;
 * - `ready`: T3 answers and accepts the key (or there is no key yet: the next command makes one).
 * The key is sent only to T3 on this machine (127.0.0.1), as every command sends it; it is never in the result.
 * Never throws.
 * @param {{ timeoutMs?: number }} [options]
 * @param {{ readServerRuntime?: Function, fetch?: Function, userdataDir?: string, tokenPath?: string }} [deps]
 */
export async function t3Status({ timeoutMs = STATUS_TIMEOUT_MS } = {}, deps = {}) {
  if (!existsSync(deps.userdataDir ?? t3UserdataDir())) {
    return { label: LABEL, state: "not-installed", hint: "Install T3 Code and open it once." };
  }
  let rt;
  try {
    rt = (deps.readServerRuntime ?? defaultReadServerRuntime)();
  } catch {
    return { label: LABEL, state: "unreachable", detail: "not running", hint: "Start T3 Code." };
  }
  const fetchFn = deps.fetch ?? fetch;
  try {
    // Any HTTP answer means the server runs (no key sent here, so a 401 counts).
    await fetchFn(`${rt.baseUrl}/api/orchestration/shell`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual", headers: { Accept: "application/json" } });
  } catch (e) {
    return { label: LABEL, state: "unreachable", detail: e?.name === "TimeoutError" ? "timed out" : "not answering", hint: "Start T3 Code, or restart it if it is open." };
  }
  const tokenPath = deps.tokenPath ?? sharedTokenPath();
  if (!existsSync(tokenPath)) return { label: LABEL, state: "ready", detail: "no API key yet: the next command makes one" };
  let token;
  try {
    token = parseTokenFileText(readFileSync(tokenPath, "utf8"));
  } catch {
    token = null;
  }
  if (!token) return { label: LABEL, state: "needs-login", detail: "the API key file is damaged", hint: "Run `grokbot-dispatcher auth` (it replaces the key)." };
  try {
    const accepted = await withTimeout(verifyToken(token, { fetch: fetchFn, serverRuntime: rt }), timeoutMs, "timeout");
    return accepted
      ? { label: LABEL, state: "ready" }
      : { label: LABEL, state: "needs-login", detail: "T3 refused the API key", hint: "Run `grokbot-dispatcher auth` (it makes a new key)." };
  } catch {
    return { label: LABEL, state: "unreachable", detail: "the API key could not be checked", hint: "Restart T3 Code, then look again." };
  }
}
