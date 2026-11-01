import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { readServerRuntime as defaultReadServerRuntime } from "./config.js";
import { verifyToken } from "./client.js";
import { parseTokenFileText } from "./token-file.js";
import { sharedTokenPath, t3UserdataDir } from "../../paths.js";
import { withTimeout } from "../../timeouts.js";

/** How long a status check waits for T3 to answer (each of its two requests). */
export const STATUS_TIMEOUT_MS = 3_000;
/**
 * How long t3ServerState waits for T3's port. Longer than a status check: Windows reports a refused connection to a
 * closed local port only after retrying it for about two seconds, and one that times out counts as "unknown".
 */
export const SERVER_PROBE_TIMEOUT_MS = 6_000;

/** Socket errors that say nothing listens on the port: the connection was refused outright. */
const REFUSED_CODES = new Set(["ECONNREFUSED"]);

/** The error (or one in its `cause` chain, or an AggregateError's `errors`) is a refused connection. */
function isRefused(error, depth = 0) {
  if (!error || depth > 5) return false;
  if (typeof error.code === "string" && REFUSED_CODES.has(error.code)) return true;
  if (Array.isArray(error.errors) && error.errors.length && error.errors.every((e) => isRefused(e, depth + 1))) return true;
  return isRefused(error.cause, depth + 1);
}

/**
 * Whether T3's server is running at all, without the key: `"stopped"` when it has no runtime file (T3 writes it when
 * its server starts; only a file the OS says isn't there, never one that can't be looked at, e.g. a folder it may not
 * read) or nothing listens on the port that file names (the connection is refused, on every OS);
 * `"running"` when anything answers there, an error status included; `"unknown"` otherwise (no answer within
 * `timeoutMs`, or any other network error), which callers treat as running. Only `"stopped"` means no T3 thread can
 * have a turn going. Never throws.
 * @param {{ timeoutMs?: number }} [options]
 * @param {{ runtimeFile?: string, serverRuntime?: { baseUrl: string }, readServerRuntime?: Function, fetch?: Function }} [deps]
 * @returns {Promise<"stopped" | "running" | "unknown">}
 */
export async function t3ServerState({ timeoutMs = SERVER_PROBE_TIMEOUT_MS } = {}, deps = {}) {
  let rt = deps.serverRuntime;
  if (!rt) {
    try {
      statSync(deps.runtimeFile ?? path.join(t3UserdataDir(), "server-runtime.json"));
    } catch (e) {
      // Not there: T3 hasn't started its server. Anything else (no access) says nothing either way.
      return e?.code === "ENOENT" || e?.code === "ENOTDIR" ? "stopped" : "unknown";
    }
    try {
      rt = (deps.readServerRuntime ?? defaultReadServerRuntime)();
    } catch {
      // There, but it can't be read or parsed.
      return "unknown";
    }
  }
  try {
    // Any HTTP answer means the server runs (no key sent here, so a 401 counts).
    const res = await (deps.fetch ?? fetch)(`${rt.baseUrl}/api/orchestration/shell`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual", headers: { Accept: "application/json" } });
    await res?.body?.cancel?.().catch(() => {});
    return "running";
  } catch (e) {
    return isRefused(e) ? "stopped" : "unknown";
  }
}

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
