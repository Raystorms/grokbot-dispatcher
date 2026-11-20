/**
 * Normalize a project workspace path for matching: forward slashes, lower-case,
 * and strip trailing slashes (keeping root "/" intact).
 */
function normalizeProjectPath(p) {
  const s = String(p ?? "").replace(/\\/g, "/").toLowerCase();
  return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

/**
 * Match a `--project` value (id, title, or workspaceRoot) against a project list.
 * Checks exact id, exact title (case-insensitive), exact normalized workspaceRoot,
 * and finally suffix match on normalized workspaceRoot (exact matches always win over suffixes).
 * Shared by T3's `resolveProject` and `launch --dry-run` so preview and execution always pick the same project.
 */
export function findProject(projects, projectRef) {
  const list = Array.isArray(projects) ? projects : [];
  const ref = String(projectRef ?? "").trim();
  if (!ref) return null;
  const byId = list.find((p) => p?.id === ref);
  if (byId) return byId;
  const lower = ref.toLowerCase();
  const byTitle = list.find((p) => String(p?.title ?? "").toLowerCase() === lower);
  if (byTitle) return byTitle;
  const refNorm = normalizeProjectPath(ref);
  const byExactPath = list.find((p) => p?.workspaceRoot && normalizeProjectPath(p.workspaceRoot) === refNorm);
  if (byExactPath) return byExactPath;
  return list.find((p) => p?.workspaceRoot && normalizeProjectPath(p.workspaceRoot).endsWith(refNorm)) ?? null;
}
