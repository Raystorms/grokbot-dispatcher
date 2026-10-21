import path from "node:path";
import { readBotTokenFile } from "./token-file.js";
import { ORCHESTRATION_HEADER, ORCHESTRATION_PROTOCOL, readServerRuntime } from "./config.js";

export function loadToken(tokenPath) {
  return readBotTokenFile(path.basename(tokenPath).replace(/\.token$/, ""), tokenPath);
}

/**
 * Error for a failed T3 HTTP request. 401/403 means T3 no longer accepts the bot's session token
 * (`code: "t3-auth"`; the CLI names the bot in the fix). Other bodies are summarised, not dumped.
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
      `T3 rejected the bot's session token (${res.status}${detail ? `: ${detail}` : ""}). Re-run auth: t3bot auth --bot <name>`,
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

export async function verifyToken(token, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
  const res = await fetchImpl(`${baseUrl}/api/orchestration/shell`, {
    headers: orchestrationHeaders(token),
  });
  return res.ok;
}

export async function getShellSnapshot(token, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
  const res = await fetchImpl(`${baseUrl}/api/orchestration/shell`, {
    headers: orchestrationHeaders(token),
  });
  if (!res.ok) throw await httpError(res, "GET /api/orchestration/shell");
  return res.json();
}

export async function getThreadSnapshot(token, threadId, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
  const res = await fetchImpl(`${baseUrl}/api/orchestration/threads/${encodeURIComponent(threadId)}`, {
    headers: orchestrationHeaders(token),
  });
  if (!res.ok) throw await httpError(res, `GET /api/orchestration/threads/${threadId}`);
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
