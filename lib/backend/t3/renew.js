import { mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { sharedTokenPath, sharedTokenRenewPath, t3BaseDir } from "../../paths.js";
import { readJsonSafe, withFileLockAsync, writeAtomic, writeJsonAtomic } from "../../json-store.js";
import { secureSecretFile } from "../../secret-file.js";
import { redactSecrets } from "../../redact.js";
import { withTimeout } from "../../timeouts.js";
import { isTokenLike, parseTokenFileText, pickTokenFromOutput } from "../../token-file.js";
import { fetchRetryingStaleSocket, verifyToken } from "./client.js";
import { readServerRuntime } from "./config.js";
import { runT3Cli } from "./cli-launch.js";

/**
 * Renewal of the shared T3 API key. T3 keys last 30 days; an expired or revoked one is refused (401), and
 * then nothing reaches T3. Two hooks keep a working key in `t3-shared.token`:
 *  - `expiring` (the watcher's hourly check, through the backend's `auth.renew`): a key with less than
 *    RENEW_BEFORE_MS left is replaced; the old one is revoked REVOKE_GRACE_MS later, once processes that
 *    still hold it have reloaded;
 *  - `refused` (any request T3 refused the key for, backend.js `authed`): a new key is minted unless
 *    another process already replaced the refused one.
 * Every step runs under the key file's lock (withFileLockAsync) and re-reads the file first, so
 * processes racing on one expiry mint one key. A new key is verified before it is stored, the file is
 * replaced whole, and only a key this tool replaced is ever revoked (by the session id in that key,
 * never by label: other installs share the label). Failed tries back off (cooldownMs), so a T3 that
 * refuses every new key can't cause a mint storm. Keys are never logged, printed or put in an error;
 * the record (`t3-shared.renew.json`) holds times, session ids and a short hash of the key only.
 */

/** The label the shared key is minted with (shown by `t3 auth session list`). */
export const SHARED_TOKEN_LABEL = "grokbot-dispatcher";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A key with less than this left is renewed. */
export const RENEW_BEFORE_MS = 5 * DAY;
/** No new try this soon after the last one (doubled for each failure in a row, up to RENEW_COOLDOWN_MAX_MS). */
export const RENEW_COOLDOWN_MS = 10 * MINUTE;
const RENEW_COOLDOWN_MAX_MS = 6 * 60 * MINUTE;
/** A replaced (still valid) key is revoked this long after the new one is stored. */
export const REVOKE_GRACE_MS = 15 * MINUTE;
/** One request to T3 during a renewal (it runs under the key lock, so it must not hang). */
const T3_REQUEST_TIMEOUT_MS = 20_000;
/** Tries at revoking one replaced key before it is left to expire by itself. */
const REVOKE_TRIES = 5;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const msOf = (value) => {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};
const isSessionId = (value) => typeof value === "string" && SESSION_ID_RE.test(value);

/**
 * The claims T3 signs into a key (`base64url(JSON{ sid, iat, exp, … }).<signature>`, times in ms):
 * { sid, issuedAt, expiresAt } (ms), or null when the key doesn't decode to that. T3's own format, so
 * only a best effort; never throws, and nothing of the key is logged.
 */
export function decodeTokenClaims(token) {
  if (!isTokenLike(token)) return null;
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object" || !isSessionId(claims.sid) || !Number.isFinite(claims.exp)) return null;
    // Seconds in some JWT-like formats; T3 writes ms.
    const ms = (n) => (n < 1e12 ? n * 1000 : n);
    return { sid: claims.sid, issuedAt: Number.isFinite(claims.iat) ? ms(claims.iat) : null, expiresAt: ms(claims.exp) };
  } catch {
    return null;
  }
}

/** A short hash that tells keys apart in the record without holding them. */
export function tokenFingerprint(token) {
  return createHash("sha256").update(String(token ?? "")).digest("hex").slice(0, 16);
}

function renewPathOf(deps) {
  return deps.renewPath ?? sharedTokenRenewPath(deps.tokenPath ?? sharedTokenPath());
}

/**
 * What renewal last did: { sessionId, fingerprint, issuedAt, expiresAt, lastMintAt, lastAttemptAt,
 * failures, lastError, pendingRevoke: [{ sessionId, fingerprint, after, tries }] } (times ISO). No key.
 */
export function readRenewRecord(deps = {}) {
  const rec = readJsonSafe(renewPathOf(deps), () => ({}));
  return rec && typeof rec === "object" && !Array.isArray(rec) ? rec : {};
}

function writeRenewRecord(rec, deps) {
  writeJsonAtomic(renewPathOf(deps), rec, { pretty: true });
}

/** Write the key file whole (temp file renamed over it), user-only. */
export function writeTokenFile(tokenPath, token, deps = {}) {
  mkdirSync(path.dirname(tokenPath), { recursive: true });
  writeAtomic(tokenPath, `${token}\n`, { mode: 0o600, beforeRename: (tmp) => secureSecretFile(tmp, deps) });
}

/** The stored key, or null when there is none or the file isn't a clean key. */
function readStoredToken(tokenPath, deps) {
  try {
    return parseTokenFileText((deps.readFileSync ?? readFileSync)(tokenPath, "utf8"));
  } catch {
    return null;
  }
}

/** verifyToken (client.js), given up after the request timeout: it runs under the key lock. */
export function verifyKeyBounded(token, deps = {}) {
  return withTimeout(verifyToken(token, deps), deps.requestTimeoutMs ?? T3_REQUEST_TIMEOUT_MS, "checking the key with T3 timed out");
}

/** Run `fn` holding the key file's lock (see withFileLockAsync): one mint at a time across processes. */
export function withKeyLock(tokenPath, fn, deps = {}) {
  return withFileLockAsync(tokenPath, fn, deps.lock ?? {});
}

/**
 * What `t3 auth session issue --json` printed: { token, sessionId, expiresAt, issuedAt } (times in ms,
 * null when unknown). A T3 that prints the bare key instead (no `--json`) is read as `--token-only`.
 * Throws without any of the output when there is no key in it.
 */
export function parseIssuedSession(stdout) {
  const text = String(stdout ?? "");
  // JSON.stringify(…, null, 2) puts `{` alone on the first line; log lines (if any) come before it.
  const start = text.search(/^\{/m);
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    let data = null;
    try {
      data = JSON.parse(text.slice(start, end + 1));
    } catch {
      data = null;
    }
    if (data && isTokenLike(data.token)) {
      const claims = decodeTokenClaims(data.token);
      return {
        token: data.token,
        sessionId: isSessionId(data.sessionId) ? data.sessionId : (claims?.sid ?? null),
        expiresAt: msOf(data.expiresAt) ?? claims?.expiresAt ?? null,
        issuedAt: claims?.issuedAt ?? null,
      };
    }
  }
  const token = pickTokenFromOutput(text);
  const claims = decodeTokenClaims(token);
  return { token, sessionId: claims?.sid ?? null, expiresAt: claims?.expiresAt ?? null, issuedAt: claims?.issuedAt ?? null };
}

/** Mint a key with the T3 CLI (`auth session issue`). Not verified or stored here; errors never hold stdout. */
export async function mintSharedToken(deps = {}) {
  const result = await runT3Cli(
    ["auth", "session", "issue", "--base-dir", (deps.t3BaseDir ?? t3BaseDir)(), "--json", "--label", SHARED_TOKEN_LABEL],
    deps,
  );
  if (result.status !== 0) {
    const detail = result.error
      ? result.error.message
      : (result.stderr || "").trim().slice(0, 300) || `exited with status ${result.status}`;
    throw new Error(`t3 auth session issue failed: ${redactSecrets(detail)}`);
  }
  return parseIssuedSession(result.stdout);
}

/**
 * When the key expires: { expiresAt (ms) | null, source: "server" | "key" | "record" | null }. Asks T3
 * (`GET /api/auth/session`, which reports the bearer's session), else the key's own claims, else the
 * record of the mint that stored this key. A T3 that is down or answers otherwise is not an error here.
 */
export async function readKeyExpiry(token, deps = {}) {
  try {
    const fetchImpl = deps.fetch ?? fetch;
    const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
    // Bounded as a whole (a body that never ends included); a timeout falls back like any failure.
    const body = await withTimeout(
      (async () => {
        const res = await fetchRetryingStaleSocket(fetchImpl, `${baseUrl}/api/auth/session`, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        });
        return res.ok ? res.json() : null;
      })(),
      deps.requestTimeoutMs ?? T3_REQUEST_TIMEOUT_MS,
      "GET /api/auth/session timed out",
    );
    const at = msOf(body?.expiresAt);
    if (body?.authenticated === true && at !== null) return { expiresAt: at, source: "server" };
  } catch {
    /* T3 down or slow, or a T3 without this endpoint: the key's own claims */
  }
  const claims = decodeTokenClaims(token);
  if (claims) return { expiresAt: claims.expiresAt, source: "key" };
  const rec = readRenewRecord(deps);
  const at = msOf(rec.expiresAt);
  if (rec.fingerprint === tokenFingerprint(token) && at !== null) return { expiresAt: at, source: "record" };
  return { expiresAt: null, source: null };
}

/**
 * Revoke T3 session `sessionId` (a key this tool replaced), authenticated with the key in use: T3's
 * `POST /api/auth/clients/revoke`, else `t3 auth session revoke`. Throws when both fail.
 */
async function revokeSession(sessionId, token, deps) {
  if (!isSessionId(sessionId)) return;
  let httpDetail;
  try {
    const fetchImpl = deps.fetch ?? fetch;
    const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
    const res = await withTimeout(
      fetchImpl(`${baseUrl}/api/auth/clients/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ sessionId }),
      }),
      deps.requestTimeoutMs ?? T3_REQUEST_TIMEOUT_MS,
      "POST /api/auth/clients/revoke timed out",
    );
    // `revoked: false` is a session T3 no longer has (expired): nothing left to revoke either.
    if (res.ok) return;
    httpDetail = `HTTP ${res.status}`;
  } catch (e) {
    httpDetail = e?.message ?? String(e);
  }
  const cli = await runT3Cli(["auth", "session", "revoke", "--base-dir", (deps.t3BaseDir ?? t3BaseDir)(), sessionId], deps);
  if (cli.status === 0) return;
  const cliDetail = cli.error ? cli.error.message : (cli.stderr || "").trim().slice(0, 200) || `exited with status ${cli.status}`;
  throw new Error(redactSecrets(`revoking T3 session ${sessionId} failed (${httpDetail}; t3 auth session revoke: ${cliDetail})`));
}

/** The session id of `token`: from its claims, else from the record when the record is about this key. */
function sessionIdOf(token, record) {
  return decodeTokenClaims(token)?.sid ?? (record.fingerprint === tokenFingerprint(token) && isSessionId(record.sessionId) ? record.sessionId : null);
}

/**
 * Revoke the replaced keys whose grace period is over. The key in use is never revoked (by session id
 * or hash). A failed revoke is kept for a later pass (up to REVOKE_TRIES), never thrown. Mutates `record`.
 * @returns {Promise<string[]>} warnings (no keys in them)
 */
async function runPendingRevokes(record, current, nowMs, deps) {
  const pending = Array.isArray(record.pendingRevoke) ? record.pendingRevoke : [];
  if (pending.length === 0 || !current) return [];
  const currentSid = sessionIdOf(current, record);
  const currentFp = tokenFingerprint(current);
  const keep = [];
  const warnings = [];
  for (const p of pending) {
    if (!isSessionId(p?.sessionId) || p.sessionId === currentSid || p.fingerprint === currentFp) continue;
    if ((msOf(p.after) ?? 0) > nowMs) {
      keep.push(p);
      continue;
    }
    try {
      await revokeSession(p.sessionId, current, deps);
    } catch (e) {
      const tries = (Number.isInteger(p.tries) ? p.tries : 0) + 1;
      if (tries < REVOKE_TRIES) keep.push({ ...p, tries });
      warnings.push(`${e?.message ?? e}${tries < REVOKE_TRIES ? " (tried again later)" : " (given up; it expires by itself)"}`);
    }
  }
  record.pendingRevoke = keep;
  return warnings;
}

/** How long after a try the next one may run: RENEW_COOLDOWN_MS, doubled for each failure in a row. */
export function cooldownMs(failures) {
  const n = Number.isInteger(failures) && failures > 1 ? failures - 1 : 0;
  return Math.min(RENEW_COOLDOWN_MS * 2 ** n, RENEW_COOLDOWN_MAX_MS);
}

/** A renewal that didn't give a working key (code `auth-renew-failed`). The message never holds a key. */
function renewFailed(detail, { expiresAt = null } = {}) {
  const err = new Error(`Getting a new shared T3 API key failed: ${redactSecrets(detail)}. Fix that, then run: grokbot-dispatcher auth --renew`);
  err.code = "auth-renew-failed";
  err.expiresAt = iso(expiresAt);
  return err;
}

function assertCooldown(record, nowMs, expiresAt) {
  const last = msOf(record.lastAttemptAt);
  if (last === null) return;
  const wait = cooldownMs(record.failures) - (nowMs - last);
  if (wait <= 0) return;
  const why = record.lastError ? `the last try failed (${record.lastError})` : "a new key was minted";
  throw renewFailed(`${why} ${Math.max(1, Math.round((nowMs - last) / MINUTE))} min ago; the next try is in ${Math.ceil(wait / MINUTE)} min`, { expiresAt });
}

/**
 * Mint, verify and store a new shared key (call with the key lock held). `replacing`: the key it
 * replaces, revoked after REVOKE_GRACE_MS when `revokeReplaced` (a key still valid; a refused one is
 * dead already). A minted key T3 refuses is not stored. Throws `auth-renew-failed`.
 * @returns {Promise<{ expiresAt: number|null, issuedAt: number|null }>}
 */
export async function mintAndStore({ tokenPath, replacing = null, revokeReplaced = false, expiresAt = null }, deps = {}) {
  const nowMs = (deps.now ?? Date.now)();
  const recDeps = { ...deps, tokenPath };
  const record = readRenewRecord(recDeps);
  const replacedSid = replacing ? sessionIdOf(replacing, record) : null;
  // Written first, so a try that dies half way still counts for the cooldown.
  record.lastAttemptAt = iso(nowMs);
  writeRenewRecord(record, recDeps);
  let minted = null;
  try {
    minted = await mintSharedToken(deps);
    if (!(await verifyKeyBounded(minted.token, deps))) {
      throw new Error("T3 refused the newly minted key; the T3 server may not be running or the base-dir may be wrong");
    }
  } catch (e) {
    record.failures = (Number.isInteger(record.failures) ? record.failures : 0) + 1;
    record.lastError = redactSecrets(String(e?.message ?? e)).slice(0, 300);
    // A minted key that isn't stored is revoked once a working key can do it (never the key in use).
    if (isSessionId(minted?.sessionId)) {
      record.pendingRevoke = [...(record.pendingRevoke ?? []), { sessionId: minted.sessionId, fingerprint: tokenFingerprint(minted.token), after: iso(nowMs) }];
    }
    writeRenewRecord(record, recDeps);
    throw renewFailed(record.lastError, { expiresAt });
  }
  // The key file first: a crash before the record is written leaves a working key (and the old one to expire).
  writeTokenFile(tokenPath, minted.token, deps);
  // The grace period runs from the swap, however long the mint took.
  const storedAt = (deps.now ?? Date.now)();
  const pending = Array.isArray(record.pendingRevoke) ? record.pendingRevoke : [];
  if (revokeReplaced && replacedSid && replacing !== minted.token) {
    pending.push({ sessionId: replacedSid, fingerprint: tokenFingerprint(replacing), after: iso(storedAt + REVOKE_GRACE_MS) });
  }
  writeRenewRecord(
    {
      sessionId: minted.sessionId,
      fingerprint: tokenFingerprint(minted.token),
      issuedAt: iso(minted.issuedAt ?? nowMs),
      expiresAt: iso(minted.expiresAt),
      lastMintAt: iso(storedAt),
      lastAttemptAt: iso(nowMs),
      failures: 0,
      lastError: null,
      pendingRevoke: pending,
    },
    recDeps,
  );
  return { expiresAt: minted.expiresAt, issuedAt: minted.issuedAt ?? nowMs };
}

/** The contract's renew result for the stored key. */
function renewResult({ renewed, expiresAt, record, warnings = [] }) {
  return {
    renewed,
    expiresAt: iso(expiresAt),
    renewAt: Number.isFinite(expiresAt) ? iso(expiresAt - RENEW_BEFORE_MS) : null,
    lastRenewAt: record.lastMintAt ?? null,
    ...(warnings.length ? { warnings } : {}),
  };
}

const inFlight = new Map();

/**
 * Renew the shared key when it needs it (see the top of this file). `reason`:
 *  - "expiring": only when less than RENEW_BEFORE_MS is left (also runs the revokes that are due);
 *  - "refused": `refusedToken` was refused by T3; nothing is minted when the stored key is another one
 *    (already renewed: the caller reloads it);
 *  - "forced" (`auth --renew`): now, without the cooldown.
 * Calls for the same reason (and refused key) share one run in a process; across processes the lock
 * and the re-read inside it do. Throws code `auth-renew-failed` when a due renewal gives no working key.
 * @returns {Promise<{ renewed: boolean, expiresAt: string|null, renewAt: string|null, lastRenewAt: string|null, warnings?: string[] }>}
 */
export function renewSharedToken({ reason = "expiring", refusedToken = null } = {}, deps = {}) {
  const tokenPath = deps.tokenPath ?? sharedTokenPath();
  const key = `${tokenPath}\0${reason}\0${reason === "refused" ? tokenFingerprint(refusedToken) : ""}`;
  const running = inFlight.get(key);
  if (running) return running;
  const run = withKeyLock(tokenPath, () => renewLocked({ reason, refusedToken, tokenPath }, deps), deps).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function renewLocked({ reason, refusedToken, tokenPath }, deps) {
  const now = deps.now ?? Date.now;
  const recDeps = { ...deps, tokenPath };
  const current = readStoredToken(tokenPath, deps);
  const record = readRenewRecord(recDeps);
  if (reason === "refused") {
    // Replaced meanwhile (another process renewed, or `auth` ran): the caller reloads that one.
    if (!refusedToken || current !== refusedToken) {
      return renewResult({ renewed: false, expiresAt: current ? (await readKeyExpiry(current, recDeps)).expiresAt : null, record });
    }
    assertCooldown(record, now(), null);
    const { expiresAt } = await mintAndStore({ tokenPath, replacing: current, revokeReplaced: false }, deps);
    return renewResult({ renewed: true, expiresAt, record: readRenewRecord(recDeps) });
  }
  if (reason === "expiring") {
    // No key, or a damaged file: that is `auth`'s to fix (the commands say so), not a renewal.
    if (!current) return renewResult({ renewed: false, expiresAt: null, record });
    const { expiresAt } = await readKeyExpiry(current, recDeps);
    if (expiresAt === null || expiresAt - now() > RENEW_BEFORE_MS) {
      const before = JSON.stringify(record.pendingRevoke ?? []);
      const warnings = await runPendingRevokes(record, current, now(), deps);
      if (JSON.stringify(record.pendingRevoke ?? []) !== before) writeRenewRecord(record, recDeps);
      return renewResult({ renewed: false, expiresAt, record, warnings });
    }
    assertCooldown(record, now(), expiresAt);
    const minted = await mintAndStore({ tokenPath, replacing: current, revokeReplaced: true, expiresAt }, deps);
    return renewResult({ renewed: true, expiresAt: minted.expiresAt, record: readRenewRecord(recDeps) });
  }
  if (reason !== "forced") throw new Error(`Unknown key renewal reason "${reason}"`);
  const valid = current ? await verifyKeyBounded(current, deps) : false;
  const minted = await mintAndStore({ tokenPath, replacing: current, revokeReplaced: valid }, deps);
  return renewResult({ renewed: true, expiresAt: minted.expiresAt, record: readRenewRecord(recDeps) });
}
