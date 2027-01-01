import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureSharedToken } from "../lib/backend/t3/auth.js";
import { t3CliLaunch as resolveLaunch } from "../lib/backend/t3/cli-launch.js";
import { orchestrationHeaders } from "../lib/backend/t3/client.js";
import { resolveToken } from "../lib/backend/t3/token-pick.js";
import {
  parseTokenFileText,
  pickTokenFromOutput,
  readTokenFile,
} from "../lib/backend/t3/token-file.js";
import { OTHER_SESSION_TOKEN, SESSION_TOKEN as TOKEN } from "./fixtures.js";

const LOG_LINE =
  "timestamp=2026-10-21T10:00:00.000Z level=INFO fiber=#12 message=\"Removed expired attachment uploads\" count=0";
const NOISY_OUTPUT = `${LOG_LINE}\n${TOKEN}\nINFO done\n`;

/**
 * Build a fake async `spawn` that records calls and resolves with stdout.
 * calls receives [cmd, args, opts] for each invocation.
 */
function makeSpawn(stdout, { calls = [], stderr = "", exitCode = 0, error = null } = {}) {
  return (cmd, args, _opts) => {
    calls.push([cmd, args]);
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    setImmediate(() => {
      if (error) {
        proc.emit("error", error);
        return;
      }
      if (stdout) proc.stdout.emit("data", stdout);
      if (stderr) proc.stderr.emit("data", stderr);
      proc.emit("close", exitCode);
    });
    return proc;
  };
}

/** A fake T3 shell endpoint that accepts only `accepted` keys; `sent` records every key it was shown. */
function fakeT3(accepted, sent = []) {
  return {
    fetch: async (_url, init) => {
      const key = init.headers.Authorization.replace(/^Bearer /, "");
      sent.push(key);
      return accepted.includes(key) ? { ok: true, status: 200 } : { ok: false, status: 401 };
    },
    serverRuntime: { baseUrl: "http://127.0.0.1:1" },
  };
}

describe("pickTokenFromOutput", () => {
  it("extracts the token from noisy issue output", () => {
    assert.equal(pickTokenFromOutput(NOISY_OUTPUT), TOKEN);
    assert.equal(pickTokenFromOutput(`${TOKEN}\r\n`), TOKEN);
  });

  it("fails clearly without echoing output when no token is present", () => {
    assert.throws(
      () => pickTokenFromOutput(`${LOG_LINE}\nINFO Server ready\n`),
      (err) => /no session token/.test(err.message) && !err.message.includes("Removed expired"),
    );
    assert.throws(() => pickTokenFromOutput(""), /no session token/);
  });

  it("refuses to guess between two different token-shaped lines", () => {
    const other = TOKEN.replace(/^e/, "f");
    assert.throws(() => pickTokenFromOutput(`${TOKEN}\n${other}\n`), /refusing to guess/);
  });
});

describe("token file validation", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-token-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("accepts a clean token file with trailing newline", () => {
    const p = path.join(dir, "t3-shared.token");
    writeFileSync(p, `${TOKEN}\n`);
    assert.equal(readTokenFile(p), TOKEN);
  });

  it("rejects a corrupted token file with a clear error that hides contents", () => {
    const p = path.join(dir, "t3-shared.token");
    writeFileSync(p, `${LOG_LINE}\n${TOKEN}\n`);
    assert.throws(
      () => readTokenFile(p),
      (err) =>
        err.message.includes("shared T3 API key file is corrupted") &&
        err.message.includes("Run: grokbot-dispatcher auth") &&
        !err.message.includes("--bot") &&
        !err.message.includes(TOKEN) &&
        !err.message.includes("Removed expired"),
    );
    assert.equal(parseTokenFileText(`${TOKEN} extra`), null);
    assert.equal(parseTokenFileText(""), null);
  });

  it("the corrupted content really is an invalid header value", () => {
    const bad = `${LOG_LINE}\n${TOKEN}`;
    assert.throws(() => new Headers(orchestrationHeaders(bad)));
    assert.doesNotThrow(() => new Headers(orchestrationHeaders(TOKEN)));
  });
});

describe("t3CliLaunch without the T3 app's CLI", () => {
  /** A T3 folder with no launcher in it, so a T3 app on the machine running the tests doesn't count. */
  const t3CliLaunch = (args, deps) => resolveLaunch(args, { t3BaseDir: () => path.join(tmpdir(), "gd-no-t3-here"), ...deps });

  it("uses the GROKBOT_DISPATCHER_T3_CLI override when set", () => {
    const { cmd, args } = t3CliLaunch(["auth", "session", "issue"], {
      env: { GROKBOT_DISPATCHER_T3_CLI: "/usr/local/bin/my-t3-cli.js" },
      execPath: "/usr/local/bin/node",
      platform: "linux",
      existsSync: () => false,
    });
    assert.equal(cmd, "/usr/local/bin/node");
    assert.deepEqual(args, ["/usr/local/bin/my-t3-cli.js", "--yes", "t3@latest", "auth", "session", "issue"]);
  });

  it("uses npm's npx-cli.js on POSIX when found", () => {
    const npxCli = "/usr/local/lib/node_modules/npm/bin/npx-cli.js";
    const { cmd, args } = t3CliLaunch(["auth", "session", "issue"], {
      env: {},
      execPath: "/usr/local/bin/node",
      platform: "linux",
      existsSync: (p) => p === npxCli,
    });
    assert.equal(cmd, "/usr/local/bin/node");
    assert.ok(args.includes(npxCli));
    assert.ok(args.includes("--yes"));
    assert.ok(args.includes("t3@latest"));
  });

  it("uses npm's npx-cli.js on Windows when found", () => {
    let checkedPath;
    const { cmd, args } = t3CliLaunch(["auth", "session", "issue"], {
      env: {},
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      platform: "win32",
      existsSync: (p) => { checkedPath = p; return true; },
    });
    assert.equal(cmd, "C:\\Program Files\\nodejs\\node.exe");
    assert.ok(
      checkedPath && checkedPath.includes("node_modules") && checkedPath.endsWith("npx-cli.js"),
      `expected a path to npx-cli.js, got ${checkedPath}`,
    );
    assert.ok(args.includes(checkedPath), "npx-cli.js must be in args");
  });

  it("each argument arrives as a separate argv element (a path with a space is one element)", () => {
    const npxCli = "/usr/local/lib/node_modules/npm/bin/npx-cli.js";
    const { args } = t3CliLaunch(["--base-dir", "C:\\Users\\me two\\.t3"], {
      env: {},
      execPath: "/usr/local/bin/node",
      platform: "linux",
      existsSync: (p) => p === npxCli,
    });
    assert.ok(args.includes("C:\\Users\\me two\\.t3"), "path with space must be one array element");
    assert.ok(!args.some((a) => a.includes("me") && a.includes("two") && a !== "C:\\Users\\me two\\.t3"), "space must not split the path");
  });

  it("falls back to plain npx on POSIX when npx-cli.js is not found", () => {
    const { cmd, args } = t3CliLaunch(["auth", "session", "issue"], {
      env: {},
      execPath: "/usr/local/bin/node",
      platform: "linux",
      existsSync: () => false,
    });
    assert.equal(cmd, "npx");
    assert.ok(args.includes("t3@latest"));
  });

  it("result never sets shell (no shell option in returned object)", () => {
    const result = t3CliLaunch(["auth", "session", "issue"], {
      env: {},
      execPath: "/usr/local/bin/node",
      platform: "linux",
      existsSync: () => false,
    });
    assert.ok(!Object.hasOwn(result, "shell"), "shell must not be set");
  });

  it("Windows cmd.exe fallback refuses arguments with metacharacters", () => {
    assert.throws(
      () =>
        t3CliLaunch(["--base-dir", "C:\\path^with&meta"], {
          env: {},
          execPath: "C:\\Program Files\\nodejs\\node.exe",
          platform: "win32",
          existsSync: () => false,
        }),
      /Cannot safely pass argument/,
    );
  });
});

describe("ensureSharedToken (auth)", () => {
  let dir;
  let tokenPath;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-auth-"));
    tokenPath = path.join(dir, "t3-shared.token");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const deps = (extra) => ({ tokenPath, legacyDir: dir, ...extra });

  it("mints one shared key, labelled for the tool (not a bot), writing only the token", async () => {
    const calls = [];
    const result = await ensureSharedToken(
      deps({ spawn: makeSpawn(NOISY_OUTPUT, { calls }), ...fakeT3([TOKEN]) }),
    );
    assert.equal(result.created, true);
    assert.equal(readFileSync(tokenPath, "utf8"), `${TOKEN}\n`);
    const [, issueArgs] = calls[0];
    assert.equal(issueArgs[issueArgs.indexOf("--label") + 1], "grokbot-dispatcher");
    assert.ok(!JSON.stringify(result).includes(TOKEN), "the key is never in the result");
  });

  it("does not write a token file when issue output has no token", async () => {
    await assert.rejects(
      ensureSharedToken(deps({ spawn: makeSpawn(`${LOG_LINE}\n`), ...fakeT3([]) })),
      /no session token/,
    );
    assert.equal(existsSync(tokenPath), false);
  });

  it("spawn failure gives a clear error without including stdout (which may hold a token)", async () => {
    const spawnErr = new Error("ENOENT: npx not found");
    await assert.rejects(
      ensureSharedToken(deps({ spawn: makeSpawn("", { error: spawnErr }), ...fakeT3([]) })),
      (e) =>
        e.message.includes("t3 auth session issue failed") &&
        e.message.includes("ENOENT") &&
        !e.message.includes(TOKEN),
    );
    assert.equal(existsSync(tokenPath), false);
  });

  it("non-zero exit with stderr gives a clear error without stdout", async () => {
    await assert.rejects(
      ensureSharedToken(
        deps({
          spawn: makeSpawn(`possible-token-${TOKEN}`, { stderr: "auth: session not found", exitCode: 1 }),
          ...fakeT3([]),
        }),
      ),
      (e) =>
        e.message.includes("t3 auth session issue failed") &&
        e.message.includes("auth: session not found") &&
        !e.message.includes(TOKEN),
    );
    assert.equal(existsSync(tokenPath), false);
  });

  it("does not store a newly minted key that T3 refuses", async () => {
    await assert.rejects(
      ensureSharedToken(deps({ spawn: makeSpawn(NOISY_OUTPUT), ...fakeT3([]) })),
      /T3 refused the newly minted key/,
    );
    assert.equal(existsSync(tokenPath), false);
  });

  it("on timeout kills the process group (not just the launcher) on POSIX", async () => {
    const killed = [];
    const slowSpawn = () => {
      const proc = new EventEmitter();
      proc.pid = 999;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      // never emits close — simulates a hung T3 subprocess tree
      return proc;
    };
    await assert.rejects(
      ensureSharedToken(
        deps({
          spawn: slowSpawn,
          platform: "linux",
          timeoutMs: 1,
          killGraceMs: 1,
          killProcess: (pid, sig) => killed.push([pid, sig]),
          ...fakeT3([]),
        }),
      ),
      /timed out/,
    );
    assert.ok(killed.length > 0, "killProcess must have been called on timeout");
    assert.deepEqual(killed[0], [-999, "SIGTERM"], "must kill the process group, not just the launcher");
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(killed[1], [-999, "SIGKILL"], "a group that ignores SIGTERM is killed after the grace period");
  });

  it("reuses the shared key when it verifies: nothing minted, no per-bot key sent", async () => {
    writeFileSync(tokenPath, `${TOKEN}\n`);
    writeFileSync(path.join(dir, "ScribeBot.token"), `${OTHER_SESSION_TOKEN}\n`);
    const calls = [];
    const sent = [];
    const result = await ensureSharedToken(
      deps({ spawn: makeSpawn(OTHER_SESSION_TOKEN, { calls }), ...fakeT3([TOKEN, OTHER_SESSION_TOKEN], sent) }),
    );
    assert.equal(result.skipped, true);
    assert.equal(result.adoptedFrom, undefined);
    assert.equal(calls.length, 0);
    assert.deepEqual([...new Set(sent)], [TOKEN], "only the shared key is sent (checked, then asked for its expiry)");
    assert.equal(readFileSync(tokenPath, "utf8"), `${TOKEN}\n`);
  });

  it("replaces a corrupted shared key without sending the corrupt content", async () => {
    // Corrupted file contains OTHER_SESSION_TOKEN embedded in log noise.
    writeFileSync(tokenPath, `${LOG_LINE}\n${OTHER_SESSION_TOKEN}\n`);
    const sent = [];
    const calls = [];
    // Spawn mints TOKEN (the new key); fakeT3 accepts TOKEN for the post-mint verify.
    const result = await ensureSharedToken(
      deps({ spawn: makeSpawn(NOISY_OUTPUT, { calls }), ...fakeT3([TOKEN], sent) }),
    );
    assert.ok(!sent.includes(OTHER_SESSION_TOKEN), "corrupted token content must never be sent to T3");
    assert.equal(result.created, true);
    assert.equal(result.replacedCorrupt, true);
    assert.ok(calls.length > 0, "spawn must have been called");
    assert.equal(readFileSync(tokenPath, "utf8"), `${TOKEN}\n`);
  });

  it("mints a new shared key when T3 refuses the old one", async () => {
    writeFileSync(tokenPath, `${OTHER_SESSION_TOKEN}\n`);
    const result = await ensureSharedToken(deps({ spawn: makeSpawn(TOKEN), ...fakeT3([TOKEN]) }));
    assert.equal(result.created, true);
    assert.equal(result.replacedRefused, true);
    assert.equal(readFileSync(tokenPath, "utf8"), `${TOKEN}\n`);
  });

  it("keeps the shared key and mints nothing when T3 fails for another reason (5xx)", async () => {
    writeFileSync(tokenPath, `${TOKEN}\n`);
    const calls = [];
    const fetch = async () => new Response("starting", { status: 503 });
    await assert.rejects(
      ensureSharedToken(deps({ spawn: makeSpawn(OTHER_SESSION_TOKEN, { calls }), fetch, serverRuntime: { baseUrl: "http://127.0.0.1:1" } })),
      (e) => e.status === 503 && e.code !== "t3-auth",
    );
    assert.equal(calls.length, 0);
    assert.equal(readFileSync(tokenPath, "utf8"), `${TOKEN}\n`);
  });

  it("keeps a shared key another command wrote during adoption instead of minting over it", async () => {
    writeFileSync(path.join(dir, "ScribeBot.token"), `${TOKEN}\n`);
    const calls = [];
    const t3 = fakeT3([TOKEN, OTHER_SESSION_TOKEN]);
    const fetch = async (url, init) => {
      if (!existsSync(tokenPath)) writeFileSync(tokenPath, `${OTHER_SESSION_TOKEN}\n`);
      return t3.fetch(url, init);
    };
    const result = await ensureSharedToken(deps({ spawn: makeSpawn(TOKEN, { calls }), ...t3, fetch }));
    assert.equal(result.skipped, true);
    assert.equal(result.adoptedFrom, undefined);
    assert.equal(calls.length, 0);
    assert.equal(readFileSync(tokenPath, "utf8"), `${OTHER_SESSION_TOKEN}\n`);
  });

  it("adopts a verified per-bot key instead of minting, leaving the old files", async () => {
    writeFileSync(path.join(dir, "CoreBot.token"), `${OTHER_SESSION_TOKEN}\n`);
    writeFileSync(path.join(dir, "ScribeBot.token"), `${TOKEN}\n`);
    const calls = [];
    const result = await ensureSharedToken(deps({ spawn: makeSpawn(OTHER_SESSION_TOKEN, { calls }), ...fakeT3([TOKEN]) }));
    assert.equal(result.adoptedFrom, "ScribeBot.token");
    assert.equal(calls.length, 0, "spawn must not be called when adopting");
    assert.equal(readFileSync(tokenPath, "utf8"), `${TOKEN}\n`);
    assert.equal(readFileSync(path.join(dir, "CoreBot.token"), "utf8"), `${OTHER_SESSION_TOKEN}\n`);
    assert.equal(readFileSync(path.join(dir, "ScribeBot.token"), "utf8"), `${TOKEN}\n`);
  });
});

describe("resolveToken (every command's key)", () => {
  let dir;
  let tokenPath;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-key-"));
    tokenPath = path.join(dir, "t3-shared.token");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const deps = (extra) => ({ tokenPath, legacyDir: dir, ...extra });

  it("reads the shared key without listing or reading any per-bot file", async () => {
    writeFileSync(tokenPath, `${TOKEN}\n`);
    writeFileSync(path.join(dir, "CoreBot.token"), `${OTHER_SESSION_TOKEN}\n`);
    const read = [];
    const sent = [];
    const got = await resolveToken(
      deps({
        readFileSync: (p, enc) => {
          read.push(path.basename(p));
          return readFileSync(p, enc);
        },
        readdirSync: () => assert.fail("per-bot files must not be listed once the shared key exists"),
        ...fakeT3([], sent),
      }),
    );
    assert.equal(got.token, TOKEN);
    assert.deepEqual(read, ["t3-shared.token"]);
    assert.equal(sent.length, 0);
  });

  it("migrates: adopts the first per-bot key that verifies, skipping corrupted and refused ones", async () => {
    writeFileSync(path.join(dir, "CoreBot.token"), `${LOG_LINE}\n${TOKEN}\n`);
    writeFileSync(path.join(dir, "GuideBot.token"), `${OTHER_SESSION_TOKEN}\n`);
    writeFileSync(path.join(dir, "ScribeBot.token"), `${TOKEN}\n`);
    writeFileSync(path.join(dir, "TestBot.token"), `${OTHER_SESSION_TOKEN}\n`);
    const sent = [];
    const got = await resolveToken(deps(fakeT3([TOKEN], sent)));
    assert.equal(got.token, TOKEN);
    assert.deepEqual(sent, [OTHER_SESSION_TOKEN, TOKEN], "the corrupted file is never sent; stops at the first good one");
    assert.equal(readFileSync(tokenPath, "utf8"), `${TOKEN}\n`);
    for (const f of ["CoreBot.token", "GuideBot.token", "ScribeBot.token", "TestBot.token"]) {
      assert.ok(existsSync(path.join(dir, f)), `${f} is kept`);
    }

    // From now on only the shared key is read.
    const again = await resolveToken(deps({ readdirSync: () => assert.fail("listed per-bot files after migration"), ...fakeT3([]) }));
    assert.equal(again.token, TOKEN);
  });

  it("points to auth when there is no shared key and no per-bot key verifies", async () => {
    writeFileSync(path.join(dir, "CoreBot.token"), "x");
    await assert.rejects(
      resolveToken(deps(fakeT3([]))),
      (e) => /No T3 API key/.test(e.message) && /run: grokbot-dispatcher auth$/.test(e.message),
    );
    assert.equal(existsSync(tokenPath), false);
  });

  it("a T3 that is down or starting fails the migration with that error, not a missing key", async () => {
    writeFileSync(path.join(dir, "ScribeBot.token"), `${TOKEN}\n`);
    const fetch = async () => new Response("", { status: 503 });
    await assert.rejects(
      resolveToken(deps({ fetch, serverRuntime: { baseUrl: "http://127.0.0.1:1" } })),
      (e) => e.status === 503 && !/No T3 API key/.test(e.message),
    );
    assert.equal(existsSync(tokenPath), false);
  });

  it("points to auth when the data folder does not exist yet", async () => {
    const missing = path.join(dir, "nope");
    await assert.rejects(
      resolveToken({ tokenPath: path.join(missing, "t3-shared.token"), legacyDir: missing, ...fakeT3([]) }),
      /run: grokbot-dispatcher auth$/,
    );
  });

  it("a corrupted shared key fails with a fix that names auth, without falling back to per-bot keys", async () => {
    writeFileSync(tokenPath, "garbage here\n");
    writeFileSync(path.join(dir, "ScribeBot.token"), `${TOKEN}\n`);
    await assert.rejects(
      resolveToken(deps({ readdirSync: () => assert.fail("per-bot files listed"), ...fakeT3([TOKEN]) })),
      (e) => /shared T3 API key file is corrupted/.test(e.message) && !e.message.includes("garbage"),
    );
  });
});
