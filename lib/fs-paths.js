import { existsSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Generic path helpers: OS-native form for output and logs, and comparison that is case-insensitive on Windows and
 * resolves symlinks. Bot worktree naming lives in lib/worktree/paths.js.
 */

/** The real path of `p` (symlinks resolved), or `path.resolve(p)` when it can't be (it isn't there). */
export function realpathOr(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Whether `dir` (a real path) is `root` or inside it. */
export function isInside(dir, root) {
  const rel = path.relative(realpathOr(root), dir);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** The names in `dir`; none when it isn't there or can't be read. */
export function listDir(dir) {
  try {
    return existsSync(dir) ? readdirSync(dir) : [];
  } catch {
    return [];
  }
}

/** OS-native path for CLI output and on-disk logs (backslashes on Windows). */
export function normalizePathNative(p) {
  if (p == null || p === "") return "";
  let normalized = path.normalize(String(p));
  if (process.platform === "win32") {
    normalized = normalized.replace(/\//g, "\\");
  }
  return normalized;
}

export function isCaseInsensitivePaths(pathOptions = {}) {
  if (pathOptions.caseInsensitive != null) return Boolean(pathOptions.caseInsensitive);
  return process.platform === "win32";
}

/**
 * The path with symlinks resolved, as git reports it (macOS: /var is /private/var; Windows: 8.3 short
 * names like C:\Users\RUNNER~1 expanded to the long ones). A part that does not exist yet keeps its
 * name under the nearest existing ancestor.
 */
function resolveSymlinks(p) {
  const parts = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(realpathSync.native(cur), ...parts);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      parts.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** Normalize path for comparison (slashes, symlinks resolved, lowercase where paths are case-insensitive). */
export function normalizePathForCompare(p, pathOptions = {}) {
  const real = path.isAbsolute(String(p)) ? resolveSymlinks(String(p)) : String(p);
  const normalized = real.replace(/\\/g, "/").replace(/\/$/, "");
  return isCaseInsensitivePaths(pathOptions) ? normalized.toLowerCase() : normalized;
}

export function pathsEqual(a, b, pathOptions = {}) {
  return normalizePathForCompare(a, pathOptions) === normalizePathForCompare(b, pathOptions);
}
