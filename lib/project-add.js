import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { WS_METHODS } from "./orchestration-constants.js";
import { getShellSnapshot } from "./t3-client.js";
import { newCommandId, orchestrationRpc } from "./ws-rpc.js";

const MUTATE_TAG = WS_METHODS.projectsMutate;

/** Comparison key for workspace roots: forward slashes, no trailing slash, case-insensitive. */
export function workspaceRootKey(p) {
  let s = String(p ?? "").trim().replace(/\\/g, "/");
  while (s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s)) s = s.slice(0, -1);
  return s.toLowerCase();
}

export function findProjectByWorkspaceRoot(projects, workspaceRoot) {
  const key = workspaceRootKey(workspaceRoot);
  return (projects ?? []).find(
    (p) => !p.deletedAt && workspaceRootKey(p.workspaceRoot) === key,
  );
}

/** Mirrors t3code cli/project.ts resolveProjectTitle: explicit title, else folder name. */
export function resolveProjectTitle(workspaceRoot, explicitTitle) {
  if (explicitTitle !== undefined) {
    const trimmed = String(explicitTitle).trim();
    if (!trimmed) throw new Error("--title must not be empty");
    return trimmed;
  }
  const name = String(workspaceRoot).split(/[\\/]/).filter(Boolean).pop()?.trim();
  return name || "project";
}

/** Require an absolute path to an existing directory; returns it resolved (no trailing slash). */
export function resolveWorkspaceRoot(rawPath, deps = {}) {
  const stat = deps.statSync ?? statSync;
  const pathImpl = deps.path ?? path;
  const p = String(rawPath ?? "").trim();
  if (!p) throw new Error("project add requires --path <absolute folder>");
  if (!pathImpl.isAbsolute(p)) throw new Error(`--path must be absolute: ${p}`);
  let info;
  try {
    info = stat(p);
  } catch {
    throw new Error(`Path does not exist: ${p}`);
  }
  if (!info.isDirectory()) throw new Error(`Path is not a directory: ${p}`);
  return pathImpl.resolve(p);
}

/**
 * Same mutation t3code's own `t3 project add` dispatches (apps/server/src/cli/project.ts).
 * Contract: packages/contracts/src/project.ts ProjectMutation "project.create".
 */
export function buildProjectCreateMutation({ workspaceRoot, title, projectId, commandId }) {
  return {
    type: "project.create",
    commandId: commandId ?? newCommandId(),
    projectId: projectId ?? randomUUID(),
    title,
    workspaceRoot,
  };
}

const summarize = (p) => ({ id: p.id, title: p.title, workspaceRoot: p.workspaceRoot });

export async function addProject(token, { path: rawPath, title }, deps = {}) {
  const workspaceRoot = resolveWorkspaceRoot(rawPath, deps);
  const shell = await (deps.getShellSnapshot ?? getShellSnapshot)(token, deps);
  const existing = findProjectByWorkspaceRoot(shell.projects, workspaceRoot);
  if (existing) return { ok: true, existing: true, project: summarize(existing) };

  const mutation = buildProjectCreateMutation({
    workspaceRoot,
    title: resolveProjectTitle(workspaceRoot, title),
  });
  const rpc = deps.orchestrationRpc ?? orchestrationRpc;
  const created = await rpc(token, MUTATE_TAG, mutation, { ...deps, timeoutMs: deps.timeoutMs ?? 30_000 });
  return { ok: true, existing: false, project: summarize(
      created ?? { id: mutation.projectId, title: mutation.title, workspaceRoot },
    ) };
}
