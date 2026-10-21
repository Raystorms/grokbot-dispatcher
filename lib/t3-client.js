import path from "node:path";
import { readBotTokenFile } from "./token-file.js";
import { ORCHESTRATION_HEADER, ORCHESTRATION_PROTOCOL, readServerRuntime } from "./config.js";

export function loadToken(tokenPath) {
  return readBotTokenFile(path.basename(tokenPath).replace(/\.token$/, ""), tokenPath);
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
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GET /api/orchestration/shell failed (${res.status}): ${body.slice(0, 200)}`);
  }
  return res.json();
}

export async function getThreadSnapshot(token, threadId, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
  const res = await fetchImpl(`${baseUrl}/api/orchestration/threads/${encodeURIComponent(threadId)}`, {
    headers: orchestrationHeaders(token),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `GET /api/orchestration/threads/${threadId} failed (${res.status}): ${body.slice(0, 200)}`,
    );
  }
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
