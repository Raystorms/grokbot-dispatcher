import { ORCHESTRATION_HEADER, ORCHESTRATION_PROTOCOL, readServerRuntime } from "./config.js";
import { noteKeyAccepted } from "./key-use.js";

/**
 * Error for a failed T3 HTTP request. 401/403 means T3 no longer accepts the shared T3 API key
 * (`code: "t3-auth"`). Other bodies are summarised, not dumped.
 */
export async function httpError(res, what) {
  const body = await res.text().catch(() => "");
  let data = null;
  try {
    data = JSON.parse(body);
  } catch {
    data = null;
  }
  const detail =
    data && typeof data === "object"
      ? [data._tag, data.code, data.reason, data.message].filter((v) => typeof v === "string" && v).join(", ")
      : body.replace(/\s+/g, " ").trim().slice(0, 200);
  if (res.status === 401 || res.status === 403) {
    const err = new Error(
      `T3 refused the shared T3 API key (${res.status}${detail ? `: ${detail}` : ""}). Re-run auth: grokbot-dispatcher auth`,
    );
    err.code = "t3-auth";
    err.status = res.status;
    return err;
  }
  const err = new Error(`${what} failed (${res.status})${detail ? `: ${detail}` : ""}`);
  err.status = res.status;
  return err;
}

export function orchestrationHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    [ORCHESTRATION_HEADER]: ORCHESTRATION_PROTOCOL,
    Accept: "application/json",
  };
}

/** Socket-level failures of a reused keep-alive connection the server already closed. */
const STALE_SOCKET_CODES = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET", "UND_ERR_CLOSED"]);

/** Whether a thrown fetch error (or one in its `cause` chain) is a reset or closed socket. */
export function isStaleSocketError(error) {
  for (let e = error, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (typeof e.code === "string" && STALE_SOCKET_CODES.has(e.code)) return true;
  }
  return false;
}

/**
 * fetch, retried once when the connection was reset or closed before a response arrived. A
 * synchronous git call (e.g. a 20 s `git worktree add`) blocks the event loop; T3 closes the idle
 * keep-alive socket meanwhile, and the next request on it fails with ECONNRESET ("fetch failed")
 * without reaching the server. HTTP error statuses are responses, so they are never retried.
 * Only for requests that are safe to repeat (GETs, the websocket-ticket POST).
 */
export async function fetchRetryingStaleSocket(fetchImpl, url, init) {
  try {
    return await fetchImpl(url, init);
  } catch (e) {
    if (!isStaleSocketError(e)) throw e;
    return fetchImpl(url, init);
  }
}

/**
 * Whether T3 accepts the key: false only when T3 refuses it (401/403). Any other failure (T3 starting
 * up, a 5xx) throws, so a good key is never taken for a refused one and replaced.
 */
export async function verifyToken(token, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
  const res = await fetchRetryingStaleSocket(fetchImpl, `${baseUrl}/api/orchestration/shell`, {
    headers: orchestrationHeaders(token),
  });
  if (res.ok) return true;
  if (res.status === 401 || res.status === 403) return false;
  throw await httpError(res, "Checking the T3 API key");
}

export async function getShellSnapshot(token, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
  const res = await fetchRetryingStaleSocket(fetchImpl, `${baseUrl}/api/orchestration/shell`, {
    headers: orchestrationHeaders(token),
  });
  if (!res.ok) throw await httpError(res, "GET /api/orchestration/shell");
  noteKeyAccepted();
  return res.json();
}

export async function getThreadSnapshot(token, threadId, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
  const res = await fetchRetryingStaleSocket(fetchImpl, `${baseUrl}/api/orchestration/threads/${encodeURIComponent(threadId)}`, {
    headers: orchestrationHeaders(token),
  });
  if (!res.ok) throw await httpError(res, `GET /api/orchestration/threads/${threadId}`);
  noteKeyAccepted();
  return res.json();
}

export function resolveProject(shell, projectRef) {
  const projects = shell.projects ?? [];
  const ref = projectRef.trim();
  const byId = projects.find((p) => p.id === ref);
  if (byId) return byId;
  const lower = ref.toLowerCase();
  const byTitle = projects.find((p) => (p.title ?? "").toLowerCase() === lower);
  if (byTitle) return byTitle;
  const norm = (p) => (p.workspaceRoot ?? "").replace(/\\/g, "/").toLowerCase();
  const refNorm = ref.replace(/\\/g, "/").toLowerCase();
  const byPath = projects.find((p) => norm(p) === refNorm || norm(p).endsWith(refNorm));
  if (byPath) return byPath;
  throw new Error(`Project not found for "${projectRef}" (use id, title, or workspaceRoot)`);
}
