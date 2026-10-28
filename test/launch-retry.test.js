// Over 400 lines: every launch and worktree failure path that must leave a retry, against one fake T3 and real temporary repos.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchRetryingStaleSocket,
  getShellSnapshot,
  getThreadSnapshot,
  isStaleSocketError,
} from "../lib/backend/t3/client.js";
import { fetchWebSocketTicket, orchestrationRpc } from "../lib/backend/t3/ws-rpc.js";
import { findThreadFromLostLaunch } from "../lib/backend/t3/launch.js";
import { withPreparedWorktree } from "../lib/worktree/prepared.js";
import { planBotWorktree } from "../lib/worktree/plan.js";
import { normalizePathNative, pathsEqual } from "../lib/worktree/paths.js";
import { resolveBusyWorktreePaths } from "../lib/worktree/busy.js";
import { runWorktreeCommand } from "../lib/worktree/command.js";
import { readThreadLog } from "../lib/thread-log.js";
import { cliEnv, withHome } from "./cli-env.js";

/** Paths compared as git reports them (macOS temp dirs sit under the /var -> /private/var symlink). */
const real = (p) => realpathSync.native(p);

const CLI = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const serverRuntime = { baseUrl: "http://t3.test" };

/** What undici throws when a reused keep-alive socket was already closed by the server. */
function resetError(code = "ECONNRESET") {
  const cause = Object.assign(new Error("read ECONNRESET"), { code });
  return Object.assign(new TypeError("fetch failed"), { cause });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** fetch that fails with `errors` in turn, then answers with `respond()`. */
function scriptedFetch(errors, respond) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET" });
    const err = errors.shift();
    if (err) throw err;
    return respond();
  };
  return { fetchImpl, calls };
}

describe("T3 HTTP calls survive a stale keep-alive socket", () => {
  it("recognises reset and closed sockets anywhere in the cause chain", () => {
    assert.equal(isStaleSocketError(resetError()), true);
    assert.equal(isStaleSocketError(resetError("UND_ERR_SOCKET")), true);
    assert.equal(isStaleSocketError(resetError("UND_ERR_CLOSED")), true);
    assert.equal(isStaleSocketError(resetError("EPIPE")), true);
    assert.equal(isStaleSocketError(resetError("ECONNREFUSED")), false);
    assert.equal(isStaleSocketError(new Error("boom")), false);
    assert.equal(isStaleSocketError(null), false);
  });

  it("the shell GET retries once after a connection reset", async () => {
    const { fetchImpl, calls } = scriptedFetch([resetError()], () => jsonResponse({ threads: [] }));
    assert.deepEqual(await getShellSnapshot("tok", { fetch: fetchImpl, serverRuntime }), { threads: [] });
    assert.equal(calls.length, 2);
  });

  it("the thread GET retries once after a closed socket", async () => {
    const { fetchImpl, calls } = scriptedFetch([resetError("UND_ERR_SOCKET")], () => jsonResponse({ id: "th" }));
    assert.deepEqual(await getThreadSnapshot("tok", "th", { fetch: fetchImpl, serverRuntime }), { id: "th" });
    assert.equal(calls.length, 2);
  });

  it("the websocket-ticket POST retries once after a connection reset", async () => {
    const { fetchImpl, calls } = scriptedFetch([resetError()], () => jsonResponse({ ticket: "t1" }));
    const out = await fetchWebSocketTicket("tok", { fetch: fetchImpl, serverRuntime });
    assert.equal(out.ticket, "t1");
    assert.deepEqual(calls.map((c) => c.method), ["POST", "POST"]);
  });

  it("retries only once: a second reset is reported", async () => {
    const { fetchImpl, calls } = scriptedFetch([resetError(), resetError()], () => jsonResponse({}));
    await assert.rejects(getShellSnapshot("tok", { fetch: fetchImpl, serverRuntime }), /fetch failed/);
    assert.equal(calls.length, 2);
  });

  it("does not retry an HTTP error status or another network error", async () => {
    const http = scriptedFetch([], () => jsonResponse({ message: "nope" }, 503));
    await assert.rejects(getShellSnapshot("tok", { fetch: http.fetchImpl, serverRuntime }), /503/);
    assert.equal(http.calls.length, 1);

    const ticket = scriptedFetch([], () => jsonResponse({ message: "nope" }, 500));
    await assert.rejects(fetchWebSocketTicket("tok", { fetch: ticket.fetchImpl, serverRuntime }), /500/);
    assert.equal(ticket.calls.length, 1);

    const refused = scriptedFetch([resetError("ECONNREFUSED")], () => jsonResponse({}));
    await assert.rejects(fetchRetryingStaleSocket(refused.fetchImpl, "http://t3.test/x"), /fetch failed/);
    assert.equal(refused.calls.length, 1);
  });

  it("a request after the event loop was blocked past the server's keep-alive timeout succeeds", async () => {
    // The server runs in another process, so it closes the idle socket while this one is blocked
    // (as T3 does during a long synchronous `git worktree add`). Like T3's shell it answers with a
    // large gzipped body; with a small plain one the client notices the close in time.
    const server = spawn(
      process.execPath,
      [
        "-e",
        `const zlib = require("node:zlib");
         const s = require("node:http").createServer((q, r) => {
           const body = zlib.gzipSync(JSON.stringify({ threads: [], n: ++s.n, pad: "x".repeat(400000) + Math.random() }));
           r.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "content-length": body.length });
           r.end(body);
         });
         s.n = 0; s.keepAliveTimeout = 3000;
         s.listen(0, "127.0.0.1", () => console.log(s.address().port));`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      const port = await new Promise((resolve, reject) => {
        server.stdout.once("data", (d) => resolve(Number(String(d).trim())));
        server.once("error", reject);
      });
      const deps = { serverRuntime: { baseUrl: `http://127.0.0.1:${port}` } };
      await getShellSnapshot("tok", deps);
      const end = Date.now() + 4500;
      while (Date.now() < end) {
        /* block the event loop, like spawnSync */
      }
      const second = await getShellSnapshot("tok", deps);
      assert.ok(second.n >= 2);
    } finally {
      server.kill();
    }
  });
});

describe("a launch that fails after grokbot-dispatcher prepared a worktree", () => {
  it("names the worktree, its branch and the exact retry", () => {
    const err = withPreparedWorktree(new Error("fetch failed"), {
      path: "D:\\Projects\\MyApp-wt-CoreBot-1",
      branch: "feature/x",
    });
    assert.deepEqual(err.preparedWorktree, {
      worktreePath: "D:\\Projects\\MyApp-wt-CoreBot-1",
      branch: "feature/x",
      retry: "--worktree --worktree-path D:\\Projects\\MyApp-wt-CoreBot-1 --branch feature/x",
    });
    assert.match(err.message, /^fetch failed\. /);
    assert.match(err.message, /--worktree --worktree-path D:\\Projects\\MyApp-wt-CoreBot-1 --branch feature\/x$/);
  });

  it("single-quotes a path with spaces, `$` or quotes in the retry, so PowerShell keeps it literal", () => {
    const spaced = withPreparedWorktree(new Error("x"), { path: "C:\\My Games\\G-wt-b-1", branch: "b" });
    assert.equal(spaced.preparedWorktree.retry, "--worktree --worktree-path 'C:\\My Games\\G-wt-b-1' --branch b");
    const dollar = withPreparedWorktree(new Error("x"), { path: "C:\\dev\\$slot-wt-b-1", branch: "feature/$slot" });
    assert.equal(dollar.preparedWorktree.retry, "--worktree --worktree-path 'C:\\dev\\$slot-wt-b-1' --branch 'feature/$slot'");
    const quote = withPreparedWorktree(new Error("x"), { path: "C:\\Bob's\\G-wt-b-1", branch: "b" });
    assert.equal(quote.preparedWorktree.retry, "--worktree --worktree-path 'C:\\Bob''s\\G-wt-b-1' --branch b");
    // PowerShell also takes curly apostrophes as single quotes.
    const curly = withPreparedWorktree(new Error("x"), { path: "C:\\dev\\Bob\u2019s\\G-wt-b-1", branch: "b\u2018x" });
    assert.equal(
      curly.preparedWorktree.retry,
      "--worktree --worktree-path 'C:\\dev\\Bob\u2019\u2019s\\G-wt-b-1' --branch 'b\u2018\u2018x'",
    );
    // PowerShell splits arguments on commas, and a leading @ splats.
    const comma = withPreparedWorktree(new Error("x"), { path: "C:\\dev\\game,old-wt-b-1", branch: "@b" });
    assert.equal(comma.preparedWorktree.retry, "--worktree --worktree-path 'C:\\dev\\game,old-wt-b-1' --branch '@b'");
  });

  it("after a lost launch answer, finds the thread T3 created on the worktree, not an older one", async () => {
    const wt = "C:\\dev\\game-wt-grok-1";
    const shell = {
      threads: [
        { id: "old", worktreePath: wt, settledAt: "2026-10-01T00:00:00Z" },
        { id: "other", worktreePath: "C:\\dev\\game-wt-grok-2" },
        { id: "new", worktreePath: "c:/dev/GAME-wt-grok-1/" },
      ],
    };
    const found = await findThreadFromLostLaunch(
      "tok",
      { worktreePath: wt, threadIdsBefore: new Set(["old", "other"]) },
      { getShellSnapshot: async () => shell },
    );
    if (process.platform === "win32") assert.equal(found?.id, "new");
    const none = await findThreadFromLostLaunch(
      "tok",
      { worktreePath: wt, threadIdsBefore: new Set(["old", "other", "new"]) },
      { getShellSnapshot: async () => shell },
    );
    assert.equal(none, null);
    const unreachable = await findThreadFromLostLaunch(
      "tok",
      { worktreePath: wt, threadIdsBefore: new Set() },
      {
        getShellSnapshot: async () => {
          throw new Error("down");
        },
      },
    );
    assert.equal(unreachable, null);
  });

  it("when the launch reached T3 but its answer was lost, says to check for a thread before retrying", () => {
    const lost = Object.assign(new Error("WebSocket closed before orchestration.launchThread completed"), {
      outcomeUnknown: true,
    });
    const err = withPreparedWorktree(lost, { path: "D:\\G-wt-b-1", branch: "feature/x" });
    assert.equal(err.preparedWorktree.launchOutcomeUnknown, true);
    assert.match(err.message, /T3 may still have created one, so look for it in T3 before retrying/);
    assert.match(err.message, /if there is no thread, launch into it with: --worktree --worktree-path/);
    const known = withPreparedWorktree(new Error("T3 rejected launch"), { path: "D:\\G-wt-b-1", branch: "b" });
    assert.equal(known.preparedWorktree.launchOutcomeUnknown, undefined);
    assert.doesNotMatch(known.message, /may have created/);
  });
});

/** WebSocket stand-in: `script(ws)` runs after the constructor. */
function fakeWebSocket(script) {
  return class {
    constructor() {
      setTimeout(() => script(this), 0);
    }
    send() {}
    close() {}
  };
}

describe("an RPC whose answer is lost after it was sent", () => {
  const rpcDeps = (WebSocket, extra = {}) => ({
    serverRuntime,
    fetch: async () => jsonResponse({ ticket: "t" }),
    WebSocket,
    ...extra,
  });
  const launch = (deps) => orchestrationRpc("tok", "orchestration.launchThread", {}, deps).catch((e) => e);

  it("a socket closed before the request was sent is a plain failure", async () => {
    const err = await launch(rpcDeps(fakeWebSocket((ws) => ws.onclose())));
    assert.match(err.message, /closed before/);
    assert.equal(err.outcomeUnknown, undefined);
  });

  it("a socket closed or errored after the request was sent leaves the outcome unknown", async () => {
    for (const end of ["onclose", "onerror"]) {
      const err = await launch(
        rpcDeps(
          fakeWebSocket((ws) => {
            ws.onopen();
            ws[end]();
          }),
        ),
      );
      assert.equal(err.outcomeUnknown, true, end);
    }
  });

  it("a timeout after the request was sent leaves the outcome unknown", async () => {
    const err = await launch(rpcDeps(fakeWebSocket((ws) => ws.onopen()), { timeoutMs: 20 }));
    assert.match(err.message, /timed out/);
    assert.equal(err.outcomeUnknown, true);
  });

  it("a rejection from T3 is a known outcome", async () => {
    const exit = { _tag: "Failure", cause: { _tag: "Fail", error: { _tag: "X", message: "no" } } };
    const err = await launch(
      rpcDeps(
        fakeWebSocket((ws) => {
          ws.onopen();
          ws.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit }) });
        }),
      ),
    );
    assert.match(err.message, /T3 rejected/);
    assert.equal(err.outcomeUnknown, undefined);
  });
});

const WT1 = "C:\\dev\\game-wt-grok-1";
const WT2 = "C:\\dev\\game-wt-grok-2";

/** WT1 was just prepared by this bot on feature/x (claimed, no commits, dirty from LFS binaries). */
function resumeInput(overrides = {}) {
  return {
    repoPath: "C:\\dev\\game",
    botName: "grok",
    branch: "feature/x",
    worktreeLines: [
      { path: "C:\\dev\\game", branch: "refs/heads/main" },
      { path: WT1, branch: "refs/heads/feature/x" },
    ],
    porcelain: { [WT1]: " M Assets/Big.fbx\n M Assets/Tex.png\n" },
    mergedBranches: { [WT1]: ["feature/x", "main"] },
    branchAncestorMerged: { [WT1]: true },
    unpushedLog: { [WT1]: "" },
    defaultBranch: "main",
    busyPaths: new Set([WT1]),
    pathReasons: new Map([[WT1, "active 30-minute worktree claim"]]),
    claimedPaths: new Set([WT1]),
    threadPaths: new Set(),
    threadsChecked: true,
    checkedOutBranches: new Set(["main", "feature/x"]),
    localBranchInfo: { atDefault: true, merged: true },
    pathOptions: { caseInsensitive: true },
    ...overrides,
  };
}

describe("retrying worktree preparation for the same branch", () => {
  it("reuses the bot's own claimed worktree on that branch as it is, even with modified files", () => {
    const plan = planBotWorktree(resumeInput());
    assert.equal(plan.action, "resume");
    assert.equal(plan.path, WT1);
    assert.equal(plan.branch, "feature/x");
    assert.deepEqual(plan.steps, []);
  });

  it("matches the worktree path case-insensitively on Windows", () => {
    const plan = planBotWorktree(resumeInput({ claimedPaths: new Set([WT1.toUpperCase()]) }));
    assert.equal(plan.action, "resume");
  });

  for (const [name, overrides] of [
    ["commits beyond origin/main", { unpushedLog: { [WT1]: "abc1234 work\n" } }],
    ["a T3 thread points at it", { threadPaths: new Set([WT1]) }],
    ["T3's thread list could not be read", { threadsChecked: false }],
    ["it is not claimed by this bot", { claimedPaths: new Set() }],
    ["a different branch was asked for", { branch: "feature/y" }],
    ["it is skip-LFS and this request is not", { skipLfsByPath: { [WT1]: true } }],
  ]) {
    it(`does not reuse it when ${name}`, () => {
      let plan;
      try {
        plan = planBotWorktree(resumeInput(overrides));
      } catch (e) {
        // The branch is still checked out in WT1, so a second worktree for it is refused, not planned with -b.
        assert.equal(e.code, "worktree-branch-busy");
        return;
      }
      assert.notEqual(plan.action, "resume");
      assert.notEqual(plan.path, WT1);
    });
  }

  it("keeps the skip-LFS mark of a skip-LFS worktree on a skip-LFS retry", () => {
    const plan = planBotWorktree(resumeInput({ skipLfs: true, skipLfsByPath: { [WT1]: true } }));
    assert.equal(plan.action, "resume");
    assert.equal(plan.skipLfs, true);
  });

  it("a non-resumable case refuses a second worktree for the branch instead of planning -b", () => {
    assert.throws(
      () => planBotWorktree(resumeInput({ threadPaths: new Set([WT1]) })),
      (e) => e.code === "worktree-branch-busy" && /feature\/x/.test(e.message) && /--branch/.test(e.hint),
    );
  });
});

describe("what holds a worktree", () => {
  function setup(threads) {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-hold-"));
    const claimsFile = path.join(dir, "claims.json");
    writeFileSync(claimsFile, JSON.stringify({ claims: [{ path: WT1, branch: "feature/x", claimedAt: new Date().toISOString() }] }));
    return {
      token: "tok",
      claimsFile,
      threadLogFile: path.join(dir, "threads.json"),
      getShellSnapshot: async () => ({ threads }),
    };
  }

  it("separates this bot's claims from paths T3 threads point at, settled ones included", async () => {
    const out = await resolveBusyWorktreePaths(
      "grok",
      setup([{ id: "t2", worktreePath: WT2, status: "idle", settledAt: "2026-10-01T00:00:00Z" }]),
    );
    assert.deepEqual([...out.claimedPaths], [WT1]);
    assert.deepEqual([...out.threadPaths], [WT2]);
    assert.equal(out.threadsChecked, true);
    assert.equal(out.busyPaths.has(WT2), false);
  });

  it("a claimed path a thread also points at is in both", async () => {
    const out = await resolveBusyWorktreePaths("grok", setup([{ id: "t1", worktreePath: WT1, status: "running", activeRunId: "r" }]));
    assert.equal(out.claimedPaths.has(WT1), true);
    assert.equal(out.threadPaths.has(WT1), true);
  });

  it("threads are unchecked without T3", async () => {
    const deps = setup([]);
    deps.getShellSnapshot = async () => {
      throw new Error("down");
    };
    assert.equal((await resolveBusyWorktreePaths("grok", deps)).threadsChecked, false);
    assert.equal((await resolveBusyWorktreePaths("grok", { ...deps, token: null })).threadsChecked, false);
  });
});

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env, encoding: "utf8" }, (error, stdout, stderr) => {
      const line = stdout.trim().split("\n").pop() ?? "";
      let json = null;
      try {
        json = JSON.parse(line);
      } catch {
        json = null;
      }
      resolve({ code: error ? error.code : 0, json, stdout, stderr });
    });
  });
}

describe("launch --worktree --repo-path end to end (fake T3)", () => {
  it("a failed launch names the kept worktree; the same command then reuses it instead of failing on the branch", async () => {
    // Long form: a Windows runner's temp is an 8.3 path (RUNNER~1), and `~` gets the path quoted in `retry`.
    const root = real(mkdtempSync(path.join(tmpdir(), "gd-launch-")));
    const origin = path.join(root, "origin.git");
    const repo = path.join(root, "game");
    git(root, "init", "--bare", "-q", "-b", "main", origin);
    git(root, "clone", "-q", origin, repo);
    for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) git(repo, "config", k, v);
    writeFileSync(path.join(repo, "Big.fbx"), "binary\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "remote", "set-head", "origin", "main");

    // Fake T3: the shell works, the websocket ticket fails, so the launch fails after the worktree.
    let threads = [];
    const seen = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/orchestration/shell") {
        res.end(JSON.stringify({ projects: [{ id: "p1", title: "game", workspaceRoot: repo }], threads }));
      } else {
        res.statusCode = 500;
        res.end(JSON.stringify({ message: "ticket unavailable" }));
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const home = path.join(root, "home");
    const t3 = path.join(home, ".t3");
    for (const d of [path.join(t3, "userdata"), path.join(t3, "caches"), path.join(home, ".grokbot-dispatcher")]) mkdirSync(d, { recursive: true });
    writeFileSync(path.join(t3, "userdata", "server-runtime.json"), JSON.stringify({ port: server.address().port }));
    writeFileSync(path.join(t3, "userdata", "model-manifest.json"), JSON.stringify({ providers: { codex: { models: [{ slug: "m1" }] } } }));
    writeFileSync(path.join(t3, "caches", "codex.json"), JSON.stringify({ instanceId: "codex", driver: "codex" }));
    writeFileSync(path.join(home, ".grokbot-dispatcher", "t3-shared.token"), `${"a".repeat(20)}.${"b".repeat(20)}\n`);
    const env = cliEnv(home);
    const args = [
      "launch", "--bot", "grok", "--project", "game", "--instance", "codex", "--model", "m1",
      "--title", "t", "--prompt", "p", "--worktree", "--repo-path", repo, "--branch", "feature/x",
    ];

    try {
      const first = await runCli(args, env);
      assert.equal(first.code, 1, first.stdout + first.stderr);
      assert.equal(first.json.ok, false);
      const wtPath = first.json.worktreePath;
      assert.equal(real(wtPath), real(path.join(root, "game-wt-grok-1")));
      assert.equal(first.json.branch, "feature/x");
      assert.equal(first.json.retry, `--worktree --worktree-path ${wtPath} --branch feature/x`);
      assert.match(first.json.error, /ticket unavailable/);
      assert.match(first.json.error, /retry with: --worktree --worktree-path/);
      assert.equal(git(wtPath, "branch", "--show-current"), "feature/x");

      // A fresh checkout of the repo with LFS binaries shows tracked binaries as modified; that must not block reuse.
      writeFileSync(path.join(wtPath, "Big.fbx"), "binary changed by checkout\n");

      const retry = await runCli(args, env);
      assert.equal(retry.code, 1);
      assert.doesNotMatch(retry.json.error, /already exists/);
      assert.equal(real(retry.json.worktreePath), real(wtPath));
      assert.equal(retry.json.branch, "feature/x");
      // Nothing was cleaned or reset.
      assert.equal(readFileSync(path.join(wtPath, "Big.fbx"), "utf8"), "binary changed by checkout\n");
      assert.equal(git(repo, "worktree", "list").split("\n").length, 2);

      // Once a T3 thread points at the worktree, the same command refuses as before.
      threads = [{ id: "th1", worktreePath: wtPath, status: "idle", settledAt: "2026-10-01T00:00:00Z" }];
      const held = await runCli(args, env);
      assert.equal(held.code, 1);
      assert.equal(held.json.code, "worktree-branch-busy");
      assert.match(held.json.hint, /--branch/);
      assert.equal(git(wtPath, "branch", "--show-current"), "feature/x");
      assert.equal(held.json.worktreePath, undefined);
      assert.ok(seen.includes("POST /api/auth/websocket-ticket"));
    } finally {
      server.close();
    }
  });
});

describe("worktree preparation whose bookkeeping fails after git", () => {
  it("still names the worktree git made, with the retry", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gd-claimfail-"));
    const origin = path.join(root, "origin.git");
    const repo = path.join(root, "game");
    git(root, "init", "--bare", "-q", "-b", "main", origin);
    git(root, "clone", "-q", origin, repo);
    for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) git(repo, "config", k, v);
    writeFileSync(path.join(repo, "a.txt"), "a\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "remote", "set-head", "origin", "main");
    const home = path.join(root, "home");
    mkdirSync(home);
    await withHome(home, async () => {
      const err = await runWorktreeCommand(
        { botName: "grok", repoPath: repo, branch: "feature/x" },
        {
          addWorktreeClaim: () => {
            throw new Error("claims file is not valid JSON");
          },
        },
      ).catch((e) => e);
      assert.match(err.message, /^claims file is not valid JSON\. grokbot-dispatcher had prepared worktree /);
      const wt = path.join(root, "game-wt-grok-1");
      assert.equal(real(err.preparedWorktree.worktreePath), real(wt));
      assert.equal(err.preparedWorktree.branch, "feature/x");
      assert.match(err.preparedWorktree.retry, /^--worktree --worktree-path .+ --branch feature\/x$/);
      assert.equal(git(wt, "branch", "--show-current"), "feature/x");
    });
  });
});

describe("launch whose answer is lost after T3 created the thread (fake T3)", () => {
  it("adopts the thread T3 created on the prepared worktree instead of suggesting a second launch", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gd-lost-"));
    const origin = path.join(root, "origin.git");
    const repo = path.join(root, "game");
    git(root, "init", "--bare", "-q", "-b", "main", origin);
    git(root, "clone", "-q", origin, repo);
    for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) git(repo, "config", k, v);
    writeFileSync(path.join(repo, "a.txt"), "a\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "remote", "set-head", "origin", "main");
    const wt = path.join(root, "game-wt-grok-1");

    // Fake T3: the launch request "creates" a thread on the worktree, then the socket drops.
    const threads = [{ id: "older", worktreePath: path.join(root, "elsewhere"), status: "idle" }];
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/orchestration/shell") {
        res.end(JSON.stringify({ projects: [{ id: "p1", title: "game", workspaceRoot: repo }], threads }));
      } else if (req.url === "/api/auth/websocket-ticket") {
        res.end(JSON.stringify({ ticket: "t" }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    server.on("upgrade", (req, socket) => {
      const accept = createHash("sha1")
        .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.once("data", () => {
        threads.push({ id: "created", worktreePath: wt, status: "running", activeRunId: "r1" });
        socket.destroy();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    const home = path.join(root, "home");
    const t3 = path.join(home, ".t3");
    for (const d of [path.join(t3, "userdata"), path.join(t3, "caches"), path.join(home, ".grokbot-dispatcher")]) mkdirSync(d, { recursive: true });
    writeFileSync(path.join(t3, "userdata", "server-runtime.json"), JSON.stringify({ port: server.address().port }));
    writeFileSync(path.join(t3, "userdata", "model-manifest.json"), JSON.stringify({ providers: { codex: { models: [{ slug: "m1" }] } } }));
    writeFileSync(path.join(t3, "caches", "codex.json"), JSON.stringify({ instanceId: "codex", driver: "codex" }));
    writeFileSync(path.join(home, ".grokbot-dispatcher", "t3-shared.token"), `${"a".repeat(20)}.${"b".repeat(20)}\n`);
    const env = cliEnv(home);
    try {
      const out = await runCli(
        [
          "launch", "--bot", "grok", "--project", "game", "--instance", "codex", "--model", "m1",
          "--title", "t", "--prompt", "p", "--worktree", "--repo-path", repo, "--branch", "feature/x",
        ],
        env,
      );
      assert.equal(out.code, 0, out.stdout + out.stderr);
      assert.equal(out.json.ok, true);
      assert.equal(out.json.threadId, "created");
      assert.equal(out.json.recoveredFromLostReply, true);
      assert.match(out.json.warnings.join(" "), /answer was lost .* created thread created/);
      const records = readThreadLog("grok", { threadLogFile: path.join(home, ".grokbot-dispatcher", "grok.threads.json") });
      assert.ok(records.some((r) => r.threadId === "created" && real(r.worktreePath) === real(wt)));
    } finally {
      server.close();
    }
  });
});

describe("worktree paths compare through symlinks", { skip: process.platform === "win32" }, () => {
  it("a path under a symlinked directory equals the real path git reports, existing or not yet created", () => {
    const root = mkdtempSync(path.join(tmpdir(), "gd-link-"));
    const realDir = path.join(root, "real");
    mkdirSync(path.join(realDir, "game-wt-grok-1"), { recursive: true });
    const link = path.join(root, "link");
    symlinkSync(realDir, link);
    assert.equal(pathsEqual(path.join(link, "game-wt-grok-1"), path.join(realDir, "game-wt-grok-1")), true);
    assert.equal(pathsEqual(path.join(link, "game-wt-grok-2"), path.join(realDir, "game-wt-grok-2")), true);
    assert.equal(pathsEqual(path.join(link, "game-wt-grok-1"), path.join(realDir, "game-wt-grok-2")), false);
  });
});
