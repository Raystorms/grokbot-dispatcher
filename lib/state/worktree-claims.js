import { botWorktreeClaimsPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { normalizePathNative, pathsEqual } from "../worktree/paths.js";

export const WORKTREE_CLAIM_TTL_MS = 30 * 60 * 1000;

/**
 * @typedef {object} WorktreeClaim
 * @property {string} path
 * @property {string} branch
 * @property {string} claimedAt ISO timestamp
 */

function claimsFile(botName, deps = {}) {
  return deps.claimsFile ?? botWorktreeClaimsPath(botName);
}

function readClaimsFile(botName, deps = {}) {
  const data = readJsonSafe(claimsFile(botName, deps));
  return Array.isArray(data?.claims) ? data.claims : [];
}

/** Locked read-modify-write of the active claims (expired ones are dropped). */
function updateClaims(botName, nowMs, fn, deps = {}) {
  updateJsonFile(
    claimsFile(botName, deps),
    (data) => {
      data.claims = fn(pruneExpiredClaims(Array.isArray(data.claims) ? data.claims : [], nowMs));
    },
    { ...deps, empty: () => ({ claims: [] }) },
  );
}

export function pruneExpiredClaims(claims, nowMs = Date.now()) {
  return claims.filter((c) => {
    const t = Date.parse(c.claimedAt);
    if (!Number.isFinite(t)) return false;
    return nowMs - t < WORKTREE_CLAIM_TTL_MS;
  });
}

export function readActiveWorktreeClaims(botName, nowMs = Date.now(), deps = {}) {
  return pruneExpiredClaims(readClaimsFile(botName, deps), nowMs);
}

export function claimedWorktreePaths(botName, nowMs = Date.now(), deps = {}) {
  return new Set(
    readActiveWorktreeClaims(botName, nowMs, deps).map((c) => normalizePathNative(c.path)),
  );
}

export function addWorktreeClaim(botName, { path: wtPath, branch }, nowMs = Date.now(), deps = {}) {
  updateClaims(
    botName,
    nowMs,
    (claims) => [
      ...claims.filter((c) => !pathsEqual(c.path, wtPath)),
      { path: normalizePathNative(wtPath), branch, claimedAt: new Date(nowMs).toISOString() },
    ],
    deps,
  );
}

export function consumeWorktreeClaim(botName, wtPath, nowMs = Date.now(), deps = {}) {
  updateClaims(botName, nowMs, (claims) => claims.filter((c) => !pathsEqual(c.path, wtPath)), deps);
}
