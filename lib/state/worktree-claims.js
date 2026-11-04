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

function claimsFile(botId, deps = {}) {
  return deps.claimsFile ?? botWorktreeClaimsPath(botId);
}

function readClaimsFile(botId, deps = {}) {
  const data = readJsonSafe(claimsFile(botId, deps));
  return Array.isArray(data?.claims) ? data.claims : [];
}

/** Locked read-modify-write of the active claims (expired ones are dropped). */
function updateClaims(botId, nowMs, fn, deps = {}) {
  updateJsonFile(
    claimsFile(botId, deps),
    (data) => {
      data.claims = fn(pruneExpiredClaims(Array.isArray(data.claims) ? data.claims : [], nowMs));
    },
    { ...deps, empty: () => ({ claims: [] }) },
  );
}

/** @returns {WorktreeClaim} */
function claimRecord(wtPath, branch, nowMs) {
  return { path: normalizePathNative(wtPath), branch, claimedAt: new Date(nowMs).toISOString() };
}

export function pruneExpiredClaims(claims, nowMs = Date.now()) {
  return claims.filter((c) => {
    const t = Date.parse(c.claimedAt);
    if (!Number.isFinite(t)) return false;
    return nowMs - t < WORKTREE_CLAIM_TTL_MS;
  });
}

export function readActiveWorktreeClaims(botId, nowMs = Date.now(), deps = {}) {
  return pruneExpiredClaims(readClaimsFile(botId, deps), nowMs);
}

export function claimedWorktreePaths(botId, nowMs = Date.now(), deps = {}) {
  return new Set(
    readActiveWorktreeClaims(botId, nowMs, deps).map((c) => normalizePathNative(c.path)),
  );
}

export function addWorktreeClaim(botId, { path: wtPath, branch }, nowMs = Date.now(), deps = {}) {
  updateClaims(
    botId,
    nowMs,
    (claims) => [
      ...claims.filter((c) => !pathsEqual(c.path, wtPath)),
      claimRecord(wtPath, branch, nowMs),
    ],
    deps,
  );
}

/**
 * Claims `wtPath` only when no active claim has it (one locked read-modify-write, so two requests
 * can't both get it). @returns {boolean} whether this call got it.
 */
export function tryClaimWorktree(botId, { path: wtPath, branch }, nowMs = Date.now(), deps = {}) {
  let got = false;
  updateClaims(
    botId,
    nowMs,
    (claims) => {
      if (claims.some((c) => pathsEqual(c.path, wtPath))) return claims;
      got = true;
      return [...claims, claimRecord(wtPath, branch, nowMs)];
    },
    deps,
  );
  return got;
}

export function consumeWorktreeClaim(botId, wtPath, nowMs = Date.now(), deps = {}) {
  updateClaims(botId, nowMs, (claims) => claims.filter((c) => !pathsEqual(c.path, wtPath)), deps);
}
