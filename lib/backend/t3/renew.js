// Over 400 lines: the key's whole lifecycle (claims, mint, verify, store, the rotation record that makes
// it crash-safe, revoke, cooldown), kept together so every step that touches the key file or its record
// is read in one place.
import { mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { sharedTokenPath, sharedTokenRenewPath, t3BaseDir } from "../../paths.js";
import { readJsonSafe, withFileLockAsync, writeAtomic, writeJsonAtomic } from "../../json-store.js";
import { secureSecretFile } from "../../secret-file.js";
import { redactSecrets } from "../../redact.js";
import { withTimeout } from "../../timeouts.js";
import { isTokenLike, parseTokenFileText, pickTokenFromOutput } from "./token-file.js";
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
 * A rotation is written to the record before the mint and again as soon as the new session is known
 * (`rotation`, see mintAndStore), so one cut short (a crash, a kill, a failed write) is finished by the
 * next step that takes the key lock (a renewal, `auth`, the watcher's check at start): the session
 * of whichever key is not in the file is queued for revoking, and the key in the file is kept.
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
 * failures, lastError, pendingRevoke: [{ sessionId, fingerprint, after, tries }], rotation? } (times
 * ISO). `rotation`, only while one is under way or was cut short: { startedAt, replacing: { sessionId,
 * fingerprint } | null, revokeReplaced, minted: { sessionId, fingerprint, issuedAt, expiresAt, at } |
 * null }. No key.
 */
export function readRenewRecord(deps = {}) {
  const rec = readJsonSafe(renewPathOf(deps), () => ({}));
  return rec && typeof rec === "object" && !Array.isArray(rec) ? rec : {};
}

function writeRenewRecord(rec, deps) {
  writeJsonAtomic(renewPathOf(deps), rec, { pretty: true, durable: true, renameSync: deps.renameSync });
}

/** Write the key file whole (temp file renamed over it), user-only. */
export function writeTokenFile(tokenPath, token, deps = {}) {
  mkdirSync(path.dirname(tokenPath), { recursive: true });
  writeAtomic(tokenPath, `${token}\n`, { mode: 0o600, durable: true, renameSync: deps.renameSync, beforeRename: (tmp) => secureSecretFile(tmp, deps) });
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

/**
 * Run `fn(recovered)` holding the key file's lock (see withFileLockAsync): one mint at a time across
 * processes. A rotation cut short is finished first (finishCutShortRotation); `recovered` says what was
 * done about it (warnings, no keys; empty when there was none).
 */
export function withKeyLock(tokenPath, fn, deps = {}) {
  return withFileLockAsync(tokenPath, () => fn(finishCutShortRotation(tokenPath, deps)), deps.lock ?? {});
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
 * Close the rotation in `record` (mutated) given the key now in the file (`stored`):
 *  - the new key is stored: the record is about it now, and the replaced key (when `revokeReplaced`) is
 *    revoked REVOKE_GRACE_MS after `nowMs` (processes holding it reload first). Returns "stored";
 *  - it isn't: the key in the file stays, the minted session is revoked (at once when it was never in
 *    the file, else after the grace period), and so is the replaced key when another key replaced it
 *    meanwhile. Returns "not-stored", or "unknown" when the mint never said which session it made.
 * @returns {"stored" | "not-stored" | "unknown" | null} null: no rotation
 */
function settleRotation(record, stored, nowMs) {
  const rot = record.rotation;
  delete record.rotation;
  if (!rot || typeof rot !== "object") return null;
  const pending = Array.isArray(record.pendingRevoke) ? record.pendingRevoke : [];
  record.pendingRevoke = pending;
  const revokeLater = (s, after) => {
    if (isSessionId(s?.sessionId) && !pending.some((p) => p?.sessionId === s.sessionId)) {
      pending.push({ sessionId: s.sessionId, fingerprint: s.fingerprint ?? null, after: iso(after) });
    }
  };
  const storedFp = stored ? tokenFingerprint(stored) : null;
  const replaced = rot.replacing && typeof rot.replacing === "object" ? rot.replacing : null;
  const minted = rot.minted && typeof rot.minted === "object" ? rot.minted : null;
  if (minted && minted.fingerprint === storedFp) {
    Object.assign(record, {
      sessionId: minted.sessionId ?? null,
      fingerprint: minted.fingerprint,
      issuedAt: minted.issuedAt ?? minted.at ?? null,
      expiresAt: minted.expiresAt ?? null,
      lastMintAt: minted.at ?? iso(nowMs),
      failures: 0,
      lastError: null,
    });
    if (rot.revokeReplaced && replaced && replaced.fingerprint !== storedFp) revokeLater(replaced, nowMs + REVOKE_GRACE_MS);
    return "stored";
  }
  const fileUnchanged = storedFp === (replaced?.fingerprint ?? null);
  if (minted) revokeLater(minted, fileUnchanged ? nowMs : nowMs + REVOKE_GRACE_MS);
  if (rot.revokeReplaced && replaced && !fileUnchanged) revokeLater(replaced, nowMs + REVOKE_GRACE_MS);
  return minted ? "not-stored" : "unknown";
}

/**
 * Finish a rotation an earlier holder of the key lock left in the record (it crashed, was killed, or a
 * write failed) by settleRotation against the key file. Call with the key lock held. Never touches the
 * key file: the key in it stays in use. Returns what it did (warnings, no keys).
 * @returns {string[]}
 */
function finishCutShortRotation(tokenPath, deps) {
  const recDeps = { ...deps, tokenPath };
  const record = readRenewRecord(recDeps);
  if (!record.rotation) return [];
  const outcome = settleRotation(record, readStoredToken(tokenPath, deps), (deps.now ?? Date.now)());
  if (outcome === null) return [];
  if (outcome !== "stored") {
    record.failures = (Number.isInteger(record.failures) ? record.failures : 0) + 1;
    record.lastError = "the last key renewal was cut short";
  }
  try {
    writeRenewRecord(record, recDeps);
  } catch (e) {
    throw renewFailed(`saving the key renewal record failed (${e?.message ?? e})`);
  }
  if (outcome === "stored") return ["A key renewal was cut short after the new key was stored; it is finished now (the replaced key is revoked after the grace period)."];
  if (outcome === "not-stored") return ["A key renewal was cut short before the new key was stored; the key in use stays, and the new key's session is revoked."];
  return [`A key renewal was cut short while T3 was issuing the new key; a key issued then can't be traced here and expires by itself (\`t3 auth session list\` shows it, label ${SHARED_TOKEN_LABEL}).`];
}

/**
 * Mint, verify and store a new shared key (call with the key lock held). `replacing`: the key it
 * replaces, revoked after REVOKE_GRACE_MS when `revokeReplaced` (a key still valid; a refused one is
 * dead already). A minted key T3 refuses is not stored. Throws `auth-renew-failed`.
 * Crash-safe: before the mint the record gets `rotation` (what is replaced), and right after it the new
 * session (`rotation.minted`), each written durably before the next step, so whatever the step a crash
 * stops at, the next holder of the lock knows which sessions to revoke (finishCutShortRotation). Only a
 * crash while the T3 CLI runs can leave a session unknown here: T3 issues it before it prints it.
 * @returns {Promise<{ expiresAt: number|null, issuedAt: number|null, record: object, warnings: string[] }>}
 */
export async function mintAndStore({ tokenPath, replacing = null, revokeReplaced = false, expiresAt = null }, deps = {}) {
  const now = deps.now ?? Date.now;
  const nowMs = now();
  const recDeps = { ...deps, tokenPath };
  const record = readRenewRecord(recDeps);
  // Written first, so a try that dies half way still counts for the cooldown, and is finished by the next one.
  record.lastAttemptAt = iso(nowMs);
  record.rotation = {
    startedAt: iso(nowMs),
    replacing: replacing ? { sessionId: sessionIdOf(replacing, record), fingerprint: tokenFingerprint(replacing) } : null,
    revokeReplaced: Boolean(replacing && revokeReplaced),
    minted: null,
  };
  try {
    writeRenewRecord(record, recDeps);
  } catch (e) {
    throw renewFailed(`saving the key renewal record failed (${e?.message ?? e}), so no key was minted`, { expiresAt });
  }
  let minted = null;
  try {
    minted = await mintSharedToken(deps);
    const entry = {
      sessionId: isSessionId(minted.sessionId) ? minted.sessionId : null,
      fingerprint: tokenFingerprint(minted.token),
      issuedAt: iso(minted.issuedAt ?? nowMs),
      expiresAt: iso(minted.expiresAt),
      at: iso(now()),
    };
    try {
      writeRenewRecord({ ...record, rotation: { ...record.rotation, minted: entry } }, recDeps);
    } catch (e) {
      // Not on record, so never stored: revoke it now (with its own key), else keep it for the record below.
      const revoked = await revokeSession(entry.sessionId, minted.token, deps).then(() => true, () => false);
      if (!revoked) record.rotation.minted = entry;
      throw e;
    }
    record.rotation.minted = entry;
    if (!(await verifyKeyBounded(minted.token, deps))) {
      throw new Error("T3 refused the newly minted key; the T3 server may not be running or the base-dir may be wrong");
    }
    // Replaced whole or not at all: if this throws, the replaced key is still the one in the file.
    writeTokenFile(tokenPath, minted.token, deps);
  } catch (e) {
    record.failures = (Number.isInteger(record.failures) ? record.failures : 0) + 1;
    record.lastError = redactSecrets(String(e?.message ?? e)).slice(0, 300);
    // A minted key that isn't stored is revoked once a working key can do it (never the key in use).
    settleRotation(record, replacing, now());
    try {
      writeRenewRecord(record, recDeps);
    } catch {
      /* the rotation left in the record is finished by the next holder of the lock */
    }
    throw renewFailed(record.lastError, { expiresAt });
  }
  // The grace period runs from the swap, however long the mint took.
  settleRotation(record, minted.token, now());
  const warnings = [];
  try {
    writeRenewRecord(record, recDeps);
  } catch (e) {
    // The new key works; the rotation left in the record is finished by the next holder of the lock.
    warnings.push(`saving the key renewal record failed (${e?.message ?? e}); the next renewal check finishes it`);
  }
  return { expiresAt: minted.expiresAt, issuedAt: minted.issuedAt ?? nowMs, record, warnings };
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
  const run = withKeyLock(tokenPath, (recovered) => renewLocked({ reason, refusedToken, tokenPath, recovered }, deps), deps).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function renewLocked({ reason, refusedToken, tokenPath, recovered }, deps) {
  const now = deps.now ?? Date.now;
  const recDeps = { ...deps, tokenPath };
  const current = readStoredToken(tokenPath, deps);
  const record = readRenewRecord(recDeps);
  const result = (fields) => renewResult({ ...fields, warnings: [...recovered, ...(fields.warnings ?? [])] });
  const minted = async (opts) => {
    const m = await mintAndStore({ tokenPath, replacing: current, ...opts }, deps);
    return result({ renewed: true, expiresAt: m.expiresAt, record: m.record, warnings: m.warnings });
  };
  if (reason === "refused") {
    // Replaced meanwhile (another process renewed, or `auth` ran): the caller reloads that one.
    if (!refusedToken || current !== refusedToken) {
      return result({ renewed: false, expiresAt: current ? (await readKeyExpiry(current, recDeps)).expiresAt : null, record });
    }
    assertCooldown(record, now(), null);
    return minted({ revokeReplaced: false });
  }
  if (reason === "expiring") {
    // No key, or a damaged file: that is `auth`'s to fix (the commands say so), not a renewal.
    if (!current) return result({ renewed: false, expiresAt: null, record });
    const { expiresAt } = await readKeyExpiry(current, recDeps);
    if (expiresAt === null || expiresAt - now() > RENEW_BEFORE_MS) {
      const before = JSON.stringify(record.pendingRevoke ?? []);
      const warnings = await runPendingRevokes(record, current, now(), deps);
      if (JSON.stringify(record.pendingRevoke ?? []) !== before) writeRenewRecord(record, recDeps);
      return result({ renewed: false, expiresAt, record, warnings });
    }
    assertCooldown(record, now(), expiresAt);
    return minted({ revokeReplaced: true, expiresAt });
  }
  if (reason !== "forced") throw new Error(`Unknown key renewal reason "${reason}"`);
  const valid = current ? await verifyKeyBounded(current, deps) : false;
  return minted({ revokeReplaced: valid });
}
