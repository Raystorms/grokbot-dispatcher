// Over 400 lines: key renewal end to end (claims, renewSharedToken, the async lock it holds, the backend's
// renew-and-retry and the CLI against a fake T3 and a fake T3 CLI), kept together as one feature.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  RENEW_BEFORE_MS,
  RENEW_COOLDOWN_MS,
  REVOKE_GRACE_MS,
  decodeTokenClaims,
  parseIssuedSession,
  readRenewRecord,
  renewSharedToken,
} from "../lib/backend/t3/renew.js";
import { authed } from "../lib/backend/t3/backend.js";
import { ensureSharedToken } from "../lib/backend/t3/auth.js";
import { noteKeyAccepted, trackKeyUse } from "../lib/backend/t3/key-use.js";
import { getShellSnapshot } from "../lib/backend/t3/client.js";
import { fetchWebSocketTicket } from "../lib/backend/t3/ws-rpc.js";
import { withFileLockAsync } from "../lib/json-store.js";
import { BIN, cliEnv } from "./cli-env.js";
import { KEY_SESSION_ID, NEW_KEY_SESSION_ID, SESSION_TOKEN, THIRD_KEY_SESSION_ID, claimsToken } from "./fixtures.js";

const DAY = 24 * 60 * 60_000;
const T0 = Date.parse("2026-10-28T00:00:00.000Z");
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * A fake T3 for renewal: accepts the keys in `accepted` on the shell endpoint, reports `serverExpiry` on
 * /api/auth/session, records revokes. Every key it is shown is kept in `seen`.
 */
function fakeT3({ accepted = new Set(), serverExpiry = new Map(), revokeStatus = 200 } = {}) {
  const revokes = [];
  const seen = [];
  return {
    accepted,
    revokes,
    seen,
    serverRuntime: { baseUrl: "http://127.0.0.1:1" },
    fetch: async (url, init = {}) => {
      const key = String(init.headers?.Authorization ?? "").replace(/^Bearer /, "");
      seen.push(key);
      const route = new URL(url).pathname;
      if (route === "/api/orchestration/shell") return accepted.has(key) ? json({ threads: [] }) : json({ _tag: "AuthError" }, 401);
      if (route === "/api/auth/session") {
        return accepted.has(key) && serverExpiry.has(key)
          ? json({ authenticated: true, expiresAt: new Date(serverExpiry.get(key)).toISOString() })
          : json({ authenticated: false });
      }
      if (route === "/api/auth/clients/revoke") {
        revokes.push({ key, sessionId: JSON.parse(init.body).sessionId });
        return revokeStatus === 200 ? json({ revoked: true }) : json({}, revokeStatus);
      }
      return json({}, 404);
    },
  };
}

/** A fake T3 CLI: `issue` prints the next of `issued` (`{ token, sessionId, expiresAt }`) as `--json` does. */
function fakeCli(issued, { calls = [], fail = null, onIssue } = {}) {
  let next = 0;
  return {
    calls,
    spawn: (_cmd, args) => {
      calls.push(args);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      setImmediate(() => {
        if (fail) {
          proc.stderr.emit("data", fail);
          proc.emit("close", 1);
          return;
        }
        if (args.includes("issue")) {
          const s = issued[next++];
          onIssue?.(s);
          proc.stdout.emit("data", `${JSON.stringify({ sessionId: s.sessionId, token: s.token, method: "bearer-access-token", expiresAt: new Date(s.expiresAt).toISOString() }, null, 2)}\n`);
        }
        proc.emit("close", 0);
      });
      return proc;
    },
  };
}

const issueCalls = (calls) => calls.filter((a) => a.includes("issue")).length;

describe("decodeTokenClaims", () => {
  it("reads the session id, issue and expiry times from a T3-shaped key", () => {
    const token = claimsToken({ sid: KEY_SESSION_ID, iat: T0, exp: T0 + 30 * DAY });
    assert.deepEqual(decodeTokenClaims(token), { sid: KEY_SESSION_ID, issuedAt: T0, expiresAt: T0 + 30 * DAY });
  });

  it("takes times in seconds as seconds", () => {
    const token = claimsToken({ iat: T0 / 1000, exp: (T0 + DAY) / 1000 });
    assert.equal(decodeTokenClaims(token).expiresAt, T0 + DAY);
  });

  it("is null for garbage, a key that doesn't decode, a session id that isn't a UUID or an expiry that isn't a number", () => {
    assert.equal(decodeTokenClaims("not a key"), null);
    assert.equal(decodeTokenClaims(SESSION_TOKEN), null);
    assert.equal(decodeTokenClaims(claimsToken({ sid: "../../etc", exp: T0 })), null);
    assert.equal(decodeTokenClaims(claimsToken({ exp: "soon" })), null);
  });
});

describe("parseIssuedSession", () => {
  const token = claimsToken({ sid: NEW_KEY_SESSION_ID, iat: T0, exp: T0 + 30 * DAY });

  it("reads `issue --json`, also after log lines", () => {
    const out = `level=INFO message="Removed expired attachment uploads"\n${JSON.stringify({ sessionId: NEW_KEY_SESSION_ID, token, expiresAt: "2026-11-27T00:00:00.000Z" }, null, 2)}\n`;
    assert.deepEqual(parseIssuedSession(out), { token, sessionId: NEW_KEY_SESSION_ID, expiresAt: Date.parse("2026-11-27T00:00:00.000Z"), issuedAt: T0 });
  });

  it("reads a bare key (a T3 without --json), its claims giving the rest", () => {
    assert.deepEqual(parseIssuedSession(`${token}\n`), { token, sessionId: NEW_KEY_SESSION_ID, expiresAt: T0 + 30 * DAY, issuedAt: T0 });
  });

  it("fails without echoing the output when there is no key", () => {
    assert.throws(() => parseIssuedSession('{"error":"boom secret-ish"}'), (e) => /no session token/.test(e.message) && !e.message.includes("secret-ish"));
  });
});

describe("renewSharedToken", () => {
  let dir;
  let tokenPath;
  let now;
  const oldToken = claimsToken({ sid: KEY_SESSION_ID, iat: T0 - 28 * DAY, exp: T0 + 2 * DAY });
  const newToken = claimsToken({ sid: NEW_KEY_SESSION_ID, iat: T0, exp: T0 + 30 * DAY });
  const thirdToken = claimsToken({ sid: THIRD_KEY_SESSION_ID, iat: T0, exp: T0 + 30 * DAY });
  const NEW = { token: newToken, sessionId: NEW_KEY_SESSION_ID, expiresAt: T0 + 30 * DAY };
  const THIRD = { token: thirdToken, sessionId: THIRD_KEY_SESSION_ID, expiresAt: T0 + 31 * DAY };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-renew-"));
    tokenPath = path.join(dir, "t3-shared.token");
    now = T0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const deps = (t3, cli, extra = {}) => ({ tokenPath, fetch: t3.fetch, serverRuntime: t3.serverRuntime, spawn: cli.spawn, now: () => now, ...extra });
  const stored = () => readFileSync(tokenPath, "utf8").trim();

  it("refused: mints one key, verifies it, then stores it (nothing revoked: the old one is dead)", async () => {
    writeFileSync(tokenPath, `${oldToken}\n`);
    const t3 = fakeT3({ accepted: new Set([newToken]) });
    const cli = fakeCli([NEW]);
    const r = await renewSharedToken({ reason: "refused", refusedToken: oldToken }, deps(t3, cli));
    assert.equal(r.renewed, true);
    assert.equal(r.expiresAt, new Date(T0 + 30 * DAY).toISOString());
    assert.equal(stored(), newToken);
    assert.equal(issueCalls(cli.calls), 1);
    const issueArgs = cli.calls[0];
    assert.equal(issueArgs[issueArgs.indexOf("--label") + 1], "grokbot-dispatcher");
    assert.ok(issueArgs.includes("--json"));
    assert.deepEqual(t3.revokes, []);
    assert.deepEqual(readRenewRecord({ tokenPath }).pendingRevoke, []);
  });

  it("refused, but the stored key is another one already: nothing minted", async () => {
    writeFileSync(tokenPath, `${newToken}\n`);
    const cli = fakeCli([THIRD]);
    const r = await renewSharedToken({ reason: "refused", refusedToken: oldToken }, deps(fakeT3({ accepted: new Set([newToken]) }), cli));
    assert.equal(r.renewed, false);
    assert.equal(cli.calls.length, 0);
    assert.equal(stored(), newToken);
  });

  it("five refusals at once mint exactly one key", async () => {
    writeFileSync(tokenPath, `${oldToken}\n`);
    const cli = fakeCli([NEW, THIRD]);
    const t3 = fakeT3({ accepted: new Set([newToken, thirdToken]) });
    const results = await Promise.all(Array.from({ length: 5 }, () => renewSharedToken({ reason: "refused", refusedToken: oldToken }, deps(t3, cli))));
    assert.equal(issueCalls(cli.calls), 1);
    assert.ok(results.every((r) => r.renewed === true), "the five share one run");
    assert.equal(stored(), newToken);
  });

  it("a minted key T3 refuses is not stored; tries back off (no spawn until the cooldown is over, then twice as long)", async () => {
    writeFileSync(tokenPath, `${oldToken}\n`);
    const cli = fakeCli([NEW, THIRD, NEW]);
    const t3 = fakeT3({ accepted: new Set() });
    const refused = () => renewSharedToken({ reason: "refused", refusedToken: oldToken }, deps(t3, cli));
    await assert.rejects(refused(), (e) => e.code === "auth-renew-failed" && /T3 refused the newly minted key/.test(e.message) && /auth --renew/.test(e.message));
    assert.equal(stored(), oldToken, "the refused new key is never stored");
    assert.equal(issueCalls(cli.calls), 1);

    now = T0 + RENEW_COOLDOWN_MS - 60_000;
    await assert.rejects(refused(), (e) => e.code === "auth-renew-failed" && /next try is in 1 min/.test(e.message));
    assert.equal(issueCalls(cli.calls), 1, "no spawn during the cooldown");

    now = T0 + RENEW_COOLDOWN_MS + 1;
    await assert.rejects(refused(), { code: "auth-renew-failed" });
    assert.equal(issueCalls(cli.calls), 2);

    // Two failures in a row: twice the cooldown.
    now += RENEW_COOLDOWN_MS + 1;
    await assert.rejects(refused(), { code: "auth-renew-failed" });
    assert.equal(issueCalls(cli.calls), 2);
    now += RENEW_COOLDOWN_MS;
    t3.accepted.add(newToken);
    const r = await refused();
    assert.equal(r.renewed, true);
    assert.equal(stored(), newToken);
  });

  it("a failed issue (T3 CLI error) gives a readable auth-renew-failed with stderr, never stdout", async () => {
    writeFileSync(tokenPath, `${oldToken}\n`);
    const cli = fakeCli([], { fail: "auth: cannot open state database\n" });
    await assert.rejects(
      renewSharedToken({ reason: "refused", refusedToken: oldToken }, deps(fakeT3(), cli)),
      (e) => e.code === "auth-renew-failed" && /t3 auth session issue failed.*: auth: cannot open state database/.test(e.message),
    );
    assert.equal(readRenewRecord({ tokenPath }).failures, 1);
  });

  it("a failed issue says which T3 CLI ran", async () => {
    writeFileSync(tokenPath, `${oldToken}\n`);
    const messageWith = (extra) =>
      renewSharedToken({ reason: "forced" }, deps(fakeT3(), fakeCli([], { fail: "MigrationError: database migration 190\n" }), extra)).then(
        () => assert.fail("the renewal fails"),
        (e) => e.message,
      );
    const home = path.dirname(tokenPath);
    assert.match(await messageWith({ env: {}, t3BaseDir: () => path.join(home, "no-t3-here") }), /issue failed \(run through npx t3@latest; if the T3 Code app is installed, open it once.*\): .*migration 190/);
    mkdirSync(path.join(home, "bin"));
    for (const name of ["t3", "t3.cmd"]) writeFileSync(path.join(home, "bin", name), `"${process.execPath}" "cli.mjs" %*\r\n`);
    assert.match(await messageWith({ env: {}, t3BaseDir: () => home }), /issue failed \(run with the installed T3 Code app's CLI\): .*migration 190/);
  });

  it("expiring: nothing is done while more than the renewal window is left", async () => {
    const fresh = claimsToken({ sid: KEY_SESSION_ID, iat: T0, exp: T0 + 20 * DAY });
    writeFileSync(tokenPath, `${fresh}\n`);
    const cli = fakeCli([NEW]);
    const r = await renewSharedToken({ reason: "expiring" }, deps(fakeT3({ accepted: new Set([fresh]) }), cli));
    assert.deepEqual(r, {
      renewed: false,
      expiresAt: new Date(T0 + 20 * DAY).toISOString(),
      renewAt: new Date(T0 + 20 * DAY - RENEW_BEFORE_MS).toISOString(),
      lastRenewAt: null,
    });
    assert.equal(cli.calls.length, 0);
  });

  it("expiring: T3's own expiry wins over the key's claims", async () => {
    const fresh = claimsToken({ sid: KEY_SESSION_ID, iat: T0, exp: T0 + 20 * DAY });
    writeFileSync(tokenPath, `${fresh}\n`);
    const cli = fakeCli([NEW]);
    const t3 = fakeT3({ accepted: new Set([fresh, newToken]), serverExpiry: new Map([[fresh, T0 + DAY]]) });
    const r = await renewSharedToken({ reason: "expiring" }, deps(t3, cli));
    assert.equal(r.renewed, true);
    assert.equal(stored(), newToken);
  });

  it("expiring: renews, stores the new key first, and revokes only the old session once the grace period is over", async () => {
    writeFileSync(tokenPath, `${oldToken}\n`);
    const cli = fakeCli([NEW], {
      onIssue: () => assert.equal(stored(), oldToken, "the old key stays in use until the new one is verified"),
    });
    const t3 = fakeT3({ accepted: new Set([oldToken, newToken]) });
    const r = await renewSharedToken({ reason: "expiring" }, deps(t3, cli));
    assert.equal(r.renewed, true);
    assert.equal(r.lastRenewAt, new Date(T0).toISOString());
    assert.equal(stored(), newToken);
    assert.deepEqual(t3.revokes, [], "not revoked at once: processes holding the old key reload it first");

    now = T0 + REVOKE_GRACE_MS - 1;
    await renewSharedToken({ reason: "expiring" }, deps(t3, cli));
    assert.deepEqual(t3.revokes, []);

    now = T0 + REVOKE_GRACE_MS + 1;
    const later = await renewSharedToken({ reason: "expiring" }, deps(t3, cli));
    assert.equal(later.renewed, false);
    assert.deepEqual(t3.revokes, [{ key: newToken, sessionId: KEY_SESSION_ID }], "the old session, revoked with the new key");
    assert.equal(issueCalls(cli.calls), 1);

    // Done: not revoked again.
    now += 60 * 60_000;
    await renewSharedToken({ reason: "expiring" }, deps(t3, cli));
    assert.equal(t3.revokes.length, 1);
  });

  it("the grace period runs from the swap, however long the mint took", async () => {
    writeFileSync(tokenPath, `${oldToken}\n`);
    // The mint (npx download, T3 start) takes five minutes.
    const cli = fakeCli([NEW], { onIssue: () => (now += 5 * 60_000) });
    const t3 = fakeT3({ accepted: new Set([oldToken, newToken]) });
    await renewSharedToken({ reason: "expiring" }, deps(t3, cli));
    now = T0 + REVOKE_GRACE_MS + 1;
    await renewSharedToken({ reason: "expiring" }, deps(t3, cli));
    assert.deepEqual(t3.revokes, [], "only ten minutes after the swap");
    now = T0 + 5 * 60_000 + REVOKE_GRACE_MS + 1;
    await renewSharedToken({ reason: "expiring" }, deps(t3, cli));
    assert.equal(t3.revokes.length, 1);
  });

  it("a T3 that never finishes answering can't hold the renewal: the expiry falls back to the key", async () => {
    const fresh = claimsToken({ sid: KEY_SESSION_ID, iat: T0, exp: T0 + 20 * DAY });
    writeFileSync(tokenPath, `${fresh}\n`);
    // A real stalled request holds a socket open; this one holds nothing, so keep the event loop up meanwhile.
    const stalled = { fetch: () => new Promise(() => {}), serverRuntime: { baseUrl: "http://127.0.0.1:1" } };
    const keepAlive = setInterval(() => {}, 10);
    const r = await renewSharedToken({ reason: "expiring" }, deps(stalled, fakeCli([]), { requestTimeoutMs: 30 })).finally(() => clearInterval(keepAlive));
    assert.equal(r.expiresAt, new Date(T0 + 20 * DAY).toISOString());
  });

  it("a verify that never answers fails the renewal (the new key is not stored)", async () => {
    writeFileSync(tokenPath, `${oldToken}\n`);
    // A real stalled request holds a socket open; this one holds nothing, so keep the event loop up meanwhile.
    const stalled = { fetch: () => new Promise(() => {}), serverRuntime: { baseUrl: "http://127.0.0.1:1" } };
    const keepAlive = setInterval(() => {}, 10);
    await assert.rejects(
      renewSharedToken({ reason: "refused", refusedToken: oldToken }, deps(stalled, fakeCli([NEW]), { requestTimeoutMs: 30 })).finally(() => clearInterval(keepAlive)),
      (e) => e.code === "auth-renew-failed" && /timed out/.test(e.message),
    );
    assert.equal(stored(), oldToken);
  });

  it("forced: a key check that never answers fails instead of holding the key lock", async () => {
    const fresh = claimsToken({ sid: KEY_SESSION_ID, iat: T0, exp: T0 + 25 * DAY });
    writeFileSync(tokenPath, `${fresh}\n`);
    const stalled = { fetch: () => new Promise(() => {}), serverRuntime: { baseUrl: "http://127.0.0.1:1" } };
    const cli = fakeCli([NEW]);
    const keepAlive = setInterval(() => {}, 10);
    await assert.rejects(
      renewSharedToken({ reason: "forced" }, deps(stalled, cli, { requestTimeoutMs: 30 })).finally(() => clearInterval(keepAlive)),
      /timed out/,
    );
    assert.equal(cli.calls.length, 0);
    assert.equal(existsSync(`${tokenPath}.lock`), false, "the lock is released");
  });

  it("a failed revoke doesn't fail the check: it is a warning, and tried again later", async () => {
    writeFileSync(tokenPath, `${oldToken}\n`);
    const t3 = fakeT3({ accepted: new Set([oldToken, newToken]), revokeStatus: 500 });
    const issue = fakeCli([NEW]);
    await renewSharedToken({ reason: "expiring" }, deps(t3, issue));
    now = T0 + REVOKE_GRACE_MS + 1;
    // The CLI fallback fails too.
    const failingCli = fakeCli([], { fail: "revoke failed\n" });
    const r = await renewSharedToken({ reason: "expiring" }, deps(t3, failingCli));
    assert.equal(r.renewed, false);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], new RegExp(`revoking T3 session ${KEY_SESSION_ID} failed .*tried again later`));
    assert.equal(failingCli.calls.length, 1);
    const revokeArgs = failingCli.calls[0];
    assert.deepEqual(revokeArgs.slice(revokeArgs.indexOf("auth"), revokeArgs.indexOf("auth") + 3), ["auth", "session", "revoke"]);
    assert.equal(revokeArgs.at(-1), KEY_SESSION_ID, "only the replaced session");
    assert.equal(readRenewRecord({ tokenPath }).pendingRevoke.length, 1);
  });

  it("forced (`auth --renew`): renews now, skipping the cooldown", async () => {
    const fresh = claimsToken({ sid: KEY_SESSION_ID, iat: T0, exp: T0 + 25 * DAY });
    writeFileSync(tokenPath, `${fresh}\n`);
    const t3 = fakeT3({ accepted: new Set([fresh, newToken, thirdToken]) });
    const cli = fakeCli([NEW, THIRD]);
    assert.equal((await renewSharedToken({ reason: "forced" }, deps(t3, cli))).renewed, true);
    assert.equal((await renewSharedToken({ reason: "forced" }, deps(t3, cli))).renewed, true);
    assert.equal(stored(), thirdToken);
    assert.deepEqual(readRenewRecord({ tokenPath }).pendingRevoke.map((p) => p.sessionId), [KEY_SESSION_ID, NEW_KEY_SESSION_ID]);
  });

  it("expiring with no key file mints nothing (that is `auth`'s job)", async () => {
    const cli = fakeCli([NEW]);
    const r = await renewSharedToken({ reason: "expiring" }, deps(fakeT3(), cli));
    assert.equal(r.renewed, false);
    assert.equal(cli.calls.length, 0);
    assert.equal(existsSync(tokenPath), false);
  });

  it("no key appears in an error, a result or the renewal record", async () => {
    writeFileSync(tokenPath, `${oldToken}\n`);
    const t3 = fakeT3({ accepted: new Set([oldToken, newToken]) });
    const results = [await renewSharedToken({ reason: "expiring" }, deps(t3, fakeCli([NEW])))];
    const errors = [];
    await renewSharedToken({ reason: "refused", refusedToken: newToken }, deps(fakeT3(), fakeCli([THIRD]))).catch((e) => errors.push(e.message));
    assert.equal(errors.length, 1);
    // The record file itself (not through readRenewRecord): what is on disk must hold no key.
    const onDisk = readFileSync(path.join(dir, "t3-shared.renew.json"), "utf8");
    for (const key of [oldToken, newToken, thirdToken]) {
      for (const text of [onDisk, JSON.stringify(results), ...errors]) assert.ok(!text.includes(key.split(".")[0]), "a key leaked");
    }
  });
});

describe("a key renewal cut short (crash or failed write at each step)", () => {
  let dir;
  let tokenPath;
  let recordPath;
  let now;
  const oldToken = claimsToken({ sid: KEY_SESSION_ID, iat: T0 - 28 * DAY, exp: T0 + 2 * DAY });
  const newToken = claimsToken({ sid: NEW_KEY_SESSION_ID, iat: T0, exp: T0 + 30 * DAY });
  const thirdToken = claimsToken({ sid: THIRD_KEY_SESSION_ID, iat: T0, exp: T0 + 30 * DAY });
  const NEW = { token: newToken, sessionId: NEW_KEY_SESSION_ID, expiresAt: T0 + 30 * DAY };
  const THIRD = { token: thirdToken, sessionId: THIRD_KEY_SESSION_ID, expiresAt: T0 + 31 * DAY };
  // A renewal's writes, in order: the record (rotation started), the record (new session known), the key
  // file, the record (rotation done).
  const WRITES = ["started", "minted", "key stored", "done"];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-renew-crash-"));
    tokenPath = path.join(dir, "t3-shared.token");
    recordPath = path.join(dir, "t3-shared.renew.json");
    now = T0;
    writeFileSync(tokenPath, `${oldToken}\n`);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const deps = (t3, cli, extra = {}) => ({ tokenPath, fetch: t3.fetch, serverRuntime: t3.serverRuntime, spawn: cli.spawn, now: () => now, ...extra });
  const stored = () => readFileSync(tokenPath, "utf8").trim();
  const files = () => Object.fromEntries([tokenPath, recordPath].map((f) => [f, existsSync(f) ? readFileSync(f, "utf8") : null]));

  /**
   * Run `run(deps)` as a process that dies at a point: right after its `afterWrite`th write to the key
   * file or the record, or (`issuing.die`, called by the fake T3 CLI) while T3 is issuing the key. From then on it does nothing
   * more (no request, no spawn, no write), and the files are left as they were at that moment.
   */
  async function crash(t3, cli, run, { afterWrite = null, issuing = null } = {}) {
    let dead = false;
    let left = null;
    let writes = 0;
    const die = () => {
      dead = true;
      left = files();
    };
    if (issuing) issuing.die = die;
    const dying = deps(t3, cli, {
      fetch: (...a) => (dead ? Promise.reject(new Error("dead")) : t3.fetch(...a)),
      spawn: (...a) => {
        if (dead) throw new Error("dead");
        return cli.spawn(...a);
      },
      renameSync: (tmp, file) => {
        if (dead) throw new Error("dead");
        renameSync(tmp, file);
        if (++writes === afterWrite) {
          die();
          throw new Error("dead");
        }
      },
    });
    await run(dying).catch(() => {});
    assert.ok(dead, "it crashed");
    for (const [file, text] of Object.entries(left)) {
      if (text === null) rmSync(file, { force: true });
      else writeFileSync(file, text);
    }
    for (const text of Object.values(left)) {
      for (const key of [oldToken, newToken, thirdToken]) assert.ok(!String(text).includes(key.split(".")[0]) || text === `${key}\n`, "no key in the record");
    }
  }

  const expiring = (d) => renewSharedToken({ reason: "expiring" }, d);

  it("cut short while T3 issues the key: the old key stays in use, the next check says so and renews", async () => {
    const t3 = fakeT3({ accepted: new Set([oldToken, newToken, thirdToken]) });
    const issuing = {};
    await crash(t3, fakeCli([NEW], { onIssue: () => issuing.die() }), expiring, { issuing });
    assert.equal(stored(), oldToken);
    now = T0 + RENEW_COOLDOWN_MS + 1;
    const cli = fakeCli([THIRD]);
    const r = await expiring(deps(t3, cli));
    assert.equal(r.renewed, true);
    assert.ok(r.warnings.some((w) => /cut short while T3 was issuing/.test(w)), r.warnings.join("\n"));
    assert.equal(stored(), thirdToken);
    assert.deepEqual(t3.revokes, [], "the key in use is never revoked");
  });

  for (const [i, step] of WRITES.entries()) {
    it(`a crash right after the write "${step}" leaves a working key, and every session that isn't stored is revoked`, async () => {
      const t3 = fakeT3({ accepted: new Set([oldToken, newToken, thirdToken]) });
      await crash(t3, fakeCli([NEW]), expiring, { afterWrite: i + 1 });
      const newStored = i >= 2;
      assert.equal(stored(), newStored ? newToken : oldToken, "the file holds a working key");
      assert.ok(t3.accepted.has(stored()));

      // The next check (the watcher's at start, or its hourly one), once the cooldown is over.
      now = T0 + RENEW_COOLDOWN_MS + 1;
      const cli = fakeCli([THIRD]);
      const r = await expiring(deps(t3, cli));
      assert.equal(r.renewed, !newStored, "the old key is renewed only when the new one never got stored");
      assert.equal(stored(), newStored ? newToken : thirdToken);
      if (i === 2) assert.ok(r.warnings.some((w) => /cut short after the new key was stored/.test(w)));
      if (i === 3) assert.equal(r.warnings, undefined, "it had finished: nothing to recover");

      // Past every grace period: each session that is not the stored key is revoked once, with the stored key.
      now += REVOKE_GRACE_MS + 1;
      await expiring(deps(t3, cli));
      now += 60 * 60_000;
      await expiring(deps(t3, cli));
      // A crash before the mint leaves no new session; one after it, a session that is revoked unless stored.
      const notStored = i === 1 ? [NEW_KEY_SESSION_ID, KEY_SESSION_ID] : [KEY_SESSION_ID];
      assert.deepEqual(t3.revokes.map((x) => x.sessionId).sort(), notStored.sort());
      assert.ok(t3.revokes.every((x) => x.key === stored()));
      assert.equal(issueCalls(cli.calls), newStored ? 0 : 1);
    });
  }

  it("a crash after a refused key's replacement was stored: finished without revoking anything (the refused key is dead)", async () => {
    const t3 = fakeT3({ accepted: new Set([newToken]) });
    await crash(t3, fakeCli([NEW]), (d) => renewSharedToken({ reason: "refused", refusedToken: oldToken }, d), { afterWrite: 3 });
    assert.equal(stored(), newToken);
    now = T0 + REVOKE_GRACE_MS + 60_000;
    const r = await expiring(deps(t3, fakeCli([])));
    assert.ok(r.warnings.some((w) => /cut short after the new key was stored/.test(w)));
    now += REVOKE_GRACE_MS + 1;
    await expiring(deps(t3, fakeCli([])));
    assert.deepEqual(t3.revokes, []);
  });

  it("`auth` finishes a renewal cut short too, and says so", async () => {
    const t3 = fakeT3({ accepted: new Set([oldToken, newToken]) });
    await crash(t3, fakeCli([NEW]), expiring, { afterWrite: 3 });
    const r = await ensureSharedToken(deps(t3, fakeCli([])));
    assert.equal(r.skipped, true);
    assert.ok(r.warnings.some((w) => /cut short after the new key was stored/.test(w)));
    now = T0 + REVOKE_GRACE_MS + 1;
    await expiring(deps(t3, fakeCli([])));
    assert.deepEqual(t3.revokes, [{ key: newToken, sessionId: KEY_SESSION_ID }]);
  });

  /** Deps whose write of `which` (the key file or the record) fails from its `nth` write on (nothing renamed). */
  const failingWrite = (t3, cli, which, nth) => {
    let n = 0;
    return deps(t3, cli, {
      renameSync: (tmp, file) => {
        if (file === which && ++n >= nth) {
          unlinkSync(tmp);
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        renameSync(tmp, file);
      },
    });
  };

  it("the record can't be saved once the new key is stored: the renewal still works (a warning), and the next check finishes it", async () => {
    const t3 = fakeT3({ accepted: new Set([oldToken, newToken]) });
    const r = await expiring(failingWrite(t3, fakeCli([NEW]), recordPath, 3));
    assert.equal(r.renewed, true);
    assert.equal(stored(), newToken);
    assert.ok(r.warnings.some((w) => /saving the key renewal record failed/.test(w)));
    now = T0 + 60_000;
    const next = await expiring(deps(t3, fakeCli([])));
    assert.ok(next.warnings.some((w) => /cut short after the new key was stored/.test(w)));
    now += REVOKE_GRACE_MS + 1;
    await expiring(deps(t3, fakeCli([])));
    assert.deepEqual(t3.revokes, [{ key: newToken, sessionId: KEY_SESSION_ID }]);
  });

  it("the new session can't be recorded: nothing stored, and that session is revoked at once with its own key", async () => {
    const t3 = fakeT3({ accepted: new Set([oldToken, newToken]) });
    await assert.rejects(expiring(failingWrite(t3, fakeCli([NEW]), recordPath, 2)), (e) => e.code === "auth-renew-failed" && /ENOSPC/.test(e.message));
    assert.equal(stored(), oldToken);
    assert.deepEqual(t3.revokes, [{ key: newToken, sessionId: NEW_KEY_SESSION_ID }]);
  });

  it("the key file can't be written: the old key stays, and the new session is revoked by the next check", async () => {
    const t3 = fakeT3({ accepted: new Set([oldToken, newToken, thirdToken]) });
    await assert.rejects(expiring(failingWrite(t3, fakeCli([NEW]), tokenPath, 1)), (e) => e.code === "auth-renew-failed" && /ENOSPC/.test(e.message));
    assert.equal(stored(), oldToken);
    assert.equal(readRenewRecord({ tokenPath }).rotation, undefined, "nothing left to finish");
    // The old key is still due (2 days left): once the cooldown is over the next check mints again, and the
    // check after it revokes the session that was never stored.
    now = T0 + RENEW_COOLDOWN_MS + 1;
    const cli = fakeCli([THIRD]);
    await expiring(deps(t3, cli));
    await expiring(deps(t3, cli));
    assert.deepEqual(t3.revokes, [{ key: thirdToken, sessionId: NEW_KEY_SESSION_ID }]);
  });

  it("the record can't be saved before the mint: nothing is minted", async () => {
    const t3 = fakeT3({ accepted: new Set([oldToken, newToken]) });
    const cli = fakeCli([NEW]);
    await assert.rejects(expiring(failingWrite(t3, cli, recordPath, 1)), (e) => e.code === "auth-renew-failed" && /no key was minted/.test(e.message));
    assert.equal(cli.calls.length, 0);
    assert.equal(stored(), oldToken);
  });
});

describe("withFileLockAsync", () => {
  let dir;
  let file;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-alock-"));
    file = path.join(dir, "t3-shared.token");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("waits without blocking the event loop, and runs the waiters one at a time", async () => {
    const order = [];
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const slow = withFileLockAsync(file, async () => {
      order.push("a-start");
      await new Promise((r) => setTimeout(r, 150));
      order.push("a-end");
    });
    const next = withFileLockAsync(file, async () => order.push("b"), { pollMs: 10 });
    await Promise.all([slow, next]);
    clearInterval(timer);
    assert.deepEqual(order, ["a-start", "a-end", "b"]);
    assert.ok(ticks >= 5, `timers ran while waiting (${ticks})`);
  });

  it("breaks a lock whose holder is dead", async () => {
    writeFileSync(`${file}.lock`, "999999:deadbeef");
    const old = new Date(Date.now() - 5000);
    utimesSync(`${file}.lock`, old, old);
    const got = await withFileLockAsync(file, async () => "ran", { pollMs: 10, lockWaitMs: 2000, pidAlive: () => false });
    assert.equal(got, "ran");
  });

  it("never takes a live holder's lock while it keeps touching it, however long it holds it", async () => {
    const holder = withFileLockAsync(file, () => new Promise((r) => setTimeout(r, 400)), { heartbeatMs: 40 });
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(withFileLockAsync(file, async () => "stolen", { staleMs: 150, pollMs: 20, lockWaitMs: 250 }), /locked by another/);
    await holder;
  });

  it("releases only its own lock", async () => {
    await withFileLockAsync(file, async () => writeFileSync(`${file}.lock`, "12345:someoneelse"));
    assert.equal(readFileSync(`${file}.lock`, "utf8"), "12345:someoneelse");
  });
});

describe("authed (the t3 backend's renew-and-retry-once)", () => {
  const OLD = { token: "old-key" };
  const FRESH = { token: "new-key" };
  /** A session as openWorker makes it: credentials read once until reset. */
  function session(sequence) {
    let i = 0;
    let cached = null;
    return {
      bot: "CoreBot",
      reads: () => i,
      connect: async () => (cached ??= sequence[Math.min(i++, sequence.length - 1)]),
      reset: () => {
        cached = null;
      },
    };
  }
  const refused = () => Object.assign(new Error("T3 refused the shared T3 API key (401). Re-run auth: grokbot-dispatcher auth"), { code: "t3-auth", status: 401 });

  it("a refusal renews the key once and retries with the new one", async () => {
    const used = [];
    const renewals = [];
    const fn = authed(
      async (s) => {
        const { token } = await s.connect();
        used.push(token);
        if (token === OLD.token) throw refused();
        return "ok";
      },
      { renew: async (opts) => renewals.push(opts) },
    );
    assert.equal(await fn(session([OLD, FRESH])), "ok");
    assert.deepEqual(used, ["old-key", "new-key"]);
    assert.deepEqual(renewals, [{ reason: "refused", refusedToken: "old-key" }]);
  });

  it("refused again after the renewal: auth-required, no loop", async () => {
    let calls = 0;
    let renewals = 0;
    const fn = authed(
      async (s) => {
        await s.connect();
        calls++;
        throw refused();
      },
      { renew: async () => renewals++ },
    );
    await assert.rejects(fn(session([OLD, FRESH])), { code: "auth-required" });
    assert.equal(calls, 2);
    assert.equal(renewals, 1);
  });

  it("no new key came (the renewal minted nothing): auth-required without a second try", async () => {
    let calls = 0;
    const fn = authed(
      async (s) => {
        await s.connect();
        calls++;
        throw refused();
      },
      { renew: async () => ({ renewed: false }) },
    );
    await assert.rejects(fn(session([OLD, OLD])), { code: "auth-required" });
    assert.equal(calls, 1);
  });

  it("a failed renewal: auth-renew-failed, saying both what T3 said and why the renewal failed", async () => {
    const fn = authed(
      async (s) => {
        await s.connect();
        throw refused();
      },
      { renew: async () => Promise.reject(Object.assign(new Error("Getting a new shared T3 API key failed: npx not found. Fix that, then run: grokbot-dispatcher auth --renew"), { code: "auth-renew-failed" })) },
    );
    await assert.rejects(fn(session([OLD])), (e) => e.code === "auth-renew-failed" && /^T3 refused the shared T3 API key \(401\)\. Getting a new shared T3 API key failed: npx not found/.test(e.message));
  });

  it("a refusal after T3 accepted the key in the same call is not repeated (a change may have gone through), but the key is renewed", async () => {
    let dispatches = 0;
    let renewals = 0;
    const fn = authed(
      async (s) => {
        const { token } = await s.connect();
        dispatches++;
        noteKeyAccepted(); // e.g. the compaction went out
        if (token === OLD.token) throw refused(); // then its status poll was refused
        return "ok";
      },
      { renew: async () => renewals++ },
    );
    await assert.rejects(fn(session([OLD, FRESH])), (e) => e.code === "auth-required" && /not repeated/.test(e.message) && /run it again/.test(e.message));
    assert.equal(dispatches, 1);
    assert.equal(renewals, 1);
  });

  it("a read-only method is retried even when refused part way through", async () => {
    const fn = authed(
      async (s) => {
        const { token } = await s.connect();
        noteKeyAccepted();
        if (token === OLD.token) throw refused();
        return "ok";
      },
      { readOnly: true, renew: async () => {} },
    );
    assert.equal(await fn(session([OLD, FRESH])), "ok");
  });

  it("the shell snapshot and the websocket ticket count as the key accepted; a refused one does not", async () => {
    const serverRuntime = { baseUrl: "http://127.0.0.1:1" };
    const accepted = trackKeyUse(async () => {
      await getShellSnapshot("k", { fetch: async () => json({}), serverRuntime });
      await fetchWebSocketTicket("k", { fetch: async () => json({ ticket: "t" }), serverRuntime });
    });
    await accepted.result;
    assert.equal(accepted.use.accepted, 2);
    const refusedCall = trackKeyUse(() => getShellSnapshot("k", { fetch: async () => json({}, 401), serverRuntime }));
    await assert.rejects(refusedCall.result, { code: "t3-auth" });
    assert.equal(refusedCall.use.accepted, 0);
  });

  it("a method that doesn't need the key never reads it", async () => {
    const s = session([OLD]);
    const fn = authed(async () => "from the log", { renew: async () => assert.fail("no renewal") });
    assert.equal(await fn(s), "from the log");
    assert.equal(s.reads(), 0);
  });

  it("other errors pass through untouched, with no renewal", async () => {
    let renewals = 0;
    const fn = authed(
      async () => {
        throw Object.assign(new Error("GET /api/orchestration/shell failed (503)"), { status: 503 });
      },
      { renew: async () => renewals++ },
    );
    await assert.rejects(fn(session([OLD])), { status: 503 });
    assert.equal(renewals, 0);
  });
});

/** A T3 over HTTP that accepts only `accepted` keys, in a temp home with `t3-shared.token` holding `stored`. */
async function fakeT3Server({ accepted, stored }) {
  const server = createServer((req, res) => {
    const key = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/orchestration/shell") {
      if (!accepted.has(key)) {
        res.statusCode = 401;
        return res.end(JSON.stringify({ _tag: "AuthError", code: "auth_invalid" }));
      }
      return res.end(JSON.stringify({ projects: [{ id: "p", title: "game", workspaceRoot: "/Users/me/game" }], threads: [] }));
    }
    if (req.url === "/api/auth/session") return res.end(JSON.stringify({ authenticated: false }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const home = mkdtempSync(path.join(tmpdir(), "gd-renew-cli-"));
  mkdirSync(path.join(home, ".t3", "userdata"), { recursive: true });
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  writeFileSync(path.join(home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ port: server.address().port }));
  const tokenPath = path.join(home, ".grokbot-dispatcher", "t3-shared.token");
  writeFileSync(tokenPath, `${stored}\n`);
  return { server, home, tokenPath, close: () => new Promise((r) => server.close(r)) };
}

/**
 * A stand-in for `npx t3@latest` (GROKBOT_DISPATCHER_T3_CLI): `issue` waits `delayMs`, counts itself in
 * `<home>/issued.count` and prints FAKE_T3_TOKEN as `--json` does; FAKE_T3_FAIL makes it fail.
 */
function writeFakeT3Cli(home) {
  const file = path.join(home, "fake-t3-cli.mjs");
  writeFileSync(
    file,
    `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (process.env.FAKE_T3_FAIL) { process.stderr.write("npm ERR! network unreachable\\n"); process.exit(1); }
if (args.includes("issue")) {
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_T3_DELAY_MS ?? 0)));
  appendFileSync(${JSON.stringify(path.join(home, "issued.count"))}, "x");
  process.stdout.write(JSON.stringify({ sessionId: process.env.FAKE_T3_SID, token: process.env.FAKE_T3_TOKEN, expiresAt: "2026-11-27T00:00:00.000Z" }, null, 2) + "\\n");
}
`,
  );
  return file;
}

function run(file, args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [file, ...args], { env, encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
      let parsed = null;
      try {
        parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "");
      } catch {
        parsed = null;
      }
      resolve({ code: error ? error.code : 0, json: parsed, stdout, stderr });
    });
  });
}

describe("renewal end to end (fake T3, fake T3 CLI)", () => {
  const oldToken = claimsToken({ sid: KEY_SESSION_ID, iat: T0 - 30 * DAY, exp: T0 });
  const newToken = claimsToken({ sid: NEW_KEY_SESSION_ID, iat: T0, exp: T0 + 30 * DAY });

  it("a command whose key T3 refuses gets a new key and succeeds; stdout holds no key", async () => {
    const t3 = await fakeT3Server({ accepted: new Set([newToken]), stored: oldToken });
    try {
      const env = cliEnv(t3.home, { GROKBOT_DISPATCHER_T3_CLI: writeFakeT3Cli(t3.home), FAKE_T3_TOKEN: newToken, FAKE_T3_SID: NEW_KEY_SESSION_ID });
      const out = await run(BIN, ["projects"], env);
      assert.equal(out.json?.ok, true, out.stdout + out.stderr);
      assert.equal(readFileSync(t3.tokenPath, "utf8"), `${newToken}\n`);
      for (const key of [oldToken, newToken]) assert.ok(!(out.stdout + out.stderr).includes(key.split(".")[0]));
    } finally {
      await t3.close();
      rmSync(t3.home, { recursive: true, force: true });
    }
  });

  it("when the renewal fails, the command prints one JSON object with code auth-renew-failed", async () => {
    const t3 = await fakeT3Server({ accepted: new Set([newToken]), stored: oldToken });
    try {
      const env = cliEnv(t3.home, { GROKBOT_DISPATCHER_T3_CLI: writeFakeT3Cli(t3.home), FAKE_T3_FAIL: "1" });
      const out = await run(BIN, ["projects"], env);
      assert.equal(out.code, 1);
      assert.equal(out.stdout.trim().split("\n").length, 1);
      assert.equal(out.json.ok, false);
      assert.equal(out.json.code, "auth-renew-failed");
      assert.match(out.json.error, /network unreachable.*auth --renew/);
      assert.equal(readFileSync(t3.tokenPath, "utf8"), `${oldToken}\n`, "the old key is left as it was");
    } finally {
      await t3.close();
      rmSync(t3.home, { recursive: true, force: true });
    }
  });

  it("two processes refused at once mint exactly one key, and the lock is not broken while the mint is slow", async () => {
    const t3 = await fakeT3Server({ accepted: new Set([newToken]), stored: oldToken });
    try {
      const cliFile = writeFakeT3Cli(t3.home);
      const script = path.join(t3.home, "renew-once.mjs");
      writeFileSync(
        script,
        `import { renewSharedToken } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "lib", "backend", "t3", "renew.js")).href)};
const [tokenPath, refusedToken, baseUrl] = process.argv.slice(2);
const r = await renewSharedToken({ reason: "refused", refusedToken }, { tokenPath, serverRuntime: { baseUrl } });
process.stdout.write(JSON.stringify({ renewed: r.renewed }) + "\\n");
`,
      );
      const env = cliEnv(t3.home, {
        GROKBOT_DISPATCHER_T3_CLI: cliFile,
        FAKE_T3_TOKEN: newToken,
        FAKE_T3_SID: NEW_KEY_SESSION_ID,
        FAKE_T3_DELAY_MS: "1500",
      });
      const baseUrl = `http://127.0.0.1:${t3.server.address().port}`;
      const outs = await Promise.all([1, 2].map(() => run(script, [t3.tokenPath, oldToken, baseUrl], env)));
      assert.deepEqual(outs.map((o) => o.json?.renewed).sort(), [false, true], outs.map((o) => o.stderr).join("\n"));
      assert.equal(readFileSync(path.join(t3.home, "issued.count"), "utf8"), "x", "one mint");
      assert.equal(readFileSync(t3.tokenPath, "utf8"), `${newToken}\n`);
    } finally {
      await t3.close();
      rmSync(t3.home, { recursive: true, force: true });
    }
  });
});
