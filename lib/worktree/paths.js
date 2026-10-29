import { realpathSync } from "node:fs";
import path from "node:path";

/**
 * Bot-owned worktree naming (<repoBasename>-wt-<bot>-<n>) and path comparison.
 */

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

/** Normalize path for comparison (slashes, symlinks resolved off Windows, optional lowercase on Windows). */
export function normalizePathForCompare(p, pathOptions = {}) {
  const real = path.isAbsolute(String(p)) ? resolveSymlinks(String(p)) : String(p);
  const normalized = real.replace(/\\/g, "/").replace(/\/$/, "");
  return isCaseInsensitivePaths(pathOptions) ? normalized.toLowerCase() : normalized;
}

export function pathsEqual(a, b, pathOptions = {}) {
  return normalizePathForCompare(a, pathOptions) === normalizePathForCompare(b, pathOptions);
}

/** Dirname that treats \\ and / like Windows paths (for git-reported paths in tests on Unix). */
export function worktreePathDirname(p) {
  const normalized = String(p).replace(/\\/g, "/").replace(/\/$/, "");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return normalized;
  return normalized.slice(0, idx);
}

export function repoBasename(repoPath) {
  const normalized = String(repoPath).replace(/\\/g, "/").replace(/\/$/, "");
  const base = normalized.split("/").pop() || normalized;
  return base.endsWith(".git") ? base.slice(0, -4) : base;
}

export function worktreeNamePrefix(repoPath, worktreeTag) {
  return `${repoBasename(repoPath)}-wt-${worktreeTag}-`;
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parse index from a worktree directory name for this repo/bot (case-insensitive on Windows).
 */
export function parseBotWorktreeDirName(dirName, repoPath, worktreeTag, pathOptions = {}) {
  const repoBase = repoBasename(repoPath);
  const flags = isCaseInsensitivePaths(pathOptions) ? "i" : "";
  const re = new RegExp(`^${escapeRegex(repoBase)}-wt-${escapeRegex(worktreeTag)}-(\\d+)$`, flags);
  const m = String(dirName).match(re);
  if (!m) return null;
  return Number(m[1]);
}

export function parseWorktreeIndex(dirName, prefix, pathOptions = {}) {
  const ci = isCaseInsensitivePaths(pathOptions);
  const dirCmp = ci ? String(dirName).toLowerCase() : String(dirName);
  const prefixCmp = ci ? String(prefix).toLowerCase() : String(prefix);
  if (!dirCmp.startsWith(prefixCmp)) return null;
  const suffix = String(dirName).slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return null;
  return Number(suffix);
}

export function listBotWorktrees(worktreeLines, repoPath, worktreeTag, pathOptions = {}) {
  const parent = normalizePathForCompare(worktreePathDirname(repoPath), pathOptions);
  const entries = [];
  for (const line of worktreeLines) {
    const wtPath = line.path;
    if (normalizePathForCompare(worktreePathDirname(wtPath), pathOptions) !== parent) continue;
    const dirName = repoBasename(wtPath);
    const index = parseBotWorktreeDirName(dirName, repoPath, worktreeTag, pathOptions);
    if (index === null) continue;
    entries.push({
      index,
      path: wtPath,
      branch: line.branch,
      bare: line.bare,
    });
  }
  entries.sort((a, b) => a.index - b.index);
  return entries;
}

export function nextWorktreeIndex(entries, additionalIndices = []) {
  const used = new Set(entries.map((e) => e.index));
  for (const n of additionalIndices) {
    if (n != null && Number.isFinite(n)) used.add(n);
  }
  let n = 1;
  while (used.has(n)) n++;
  return n;
}

export function isPathBusy(wtPath, busyPaths, pathOptions = {}) {
  const native = normalizePathNative(wtPath);
  if (busyPaths.has(native)) return true;
  if (busyPaths.has(wtPath)) return true;
  const norm = normalizePathForCompare(wtPath, pathOptions);
  for (const p of busyPaths) {
    if (normalizePathForCompare(p, pathOptions) === norm) return true;
  }
  return false;
}

export function pathBusyReason(wtPath, busyPaths, pathReasons, pathOptions = {}) {
  const native = normalizePathNative(wtPath);
  if (pathReasons?.has(native)) return pathReasons.get(native);
  for (const p of busyPaths) {
    if (pathsEqual(p, native, pathOptions) || pathsEqual(p, wtPath, pathOptions)) {
      return pathReasons?.get(p) ?? "worktree path is busy";
    }
  }
  return null;
}
