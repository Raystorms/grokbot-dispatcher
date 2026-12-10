// The codex backend (lib/backend/codex/): its client for the Codex app-server daemon, its sandbox, and its feed,
// which turns what the daemon reports into the shared session feed's events. The daemon is a stand-in
// (test/helpers/fake-codex-daemon.js) on a real Unix socket; what it sends is recorded from the real Codex CLI
// (test/fixtures/codex-<version>/, test/codex-fixtures.js).
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openRpc } from "../lib/backend/codex/rpc.js";
import { assertSupportedPlatform, connectDaemon, parseDaemonStart, resumeCommand, startDaemon } from "../lib/backend/codex/daemon.js";
import { threadSandbox, turnSettings } from "../lib/backend/codex/sandbox.js";
import { approveRequest, compactThread, launchThread, sendPrompt, stopSession, waitForTurn } from "../lib/backend/codex/session-ops.js";
import { askKey, notificationEvents, report, requestEvents, resolvedEvents, turnsEvents } from "../lib/backend/codex/feed.js";
import { createCodexStream, POLL_IDLE_MS, POLL_MS } from "../lib/backend/codex/live.js";
import { usageAccounts, usageOutput } from "../lib/backend/codex/usage.js";
import { buildCodexReadView } from "../lib/backend/codex/read.js";
import { resolveThreadId, threadIdOf } from "../lib/backend/codex/ids.js";
import { codexBackend, codexBusyWorktrees } from "../lib/backend/codex/backend.js";
import { normalizePathNative } from "../lib/fs-paths.js";
import { openWorker } from "../lib/backend/index.js";
import { buildUsageBlock } from "../lib/wake/usage.js";
import { hookInboxDir, notifyConfigPath } from "../lib/paths.js";
import { writeJsonAtomic } from "../lib/json-store.js";
import { readSentLog, recordSentMessage } from "../lib/state/sent-log.js";
import { findSession, markSession, readSessionRegistry, recordSession, updateSessions } from "../lib/state/session-registry.js";
import { promptDigest, writeHookEvent } from "../lib/sessions/hook-events.js";
import { ingestHookEvents, SESSION_TICK_MS, sessionShellThread } from "../lib/sessions/session-feed.js";
import { readTakeovers, updateTakeover } from "../lib/state/takeover-store.js";
import { assertBotMaySendInto } from "../lib/state/thread-access.js";
import { createLane } from "../lib/watcher/lane.js";
import { withHome } from "./cli-env.js";
import { codexUuid } from "./fixtures.js";
import { CODEX_VERSION, codexFixture, recordedClock, responseOf, streamOf } from "./codex-fixtures.js";
import { startFakeDaemon } from "./helpers/fake-codex-daemon.js";
import { fakeTimers, flush } from "./helpers/fake-timers.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { trackedThreads, upsertThread } from "../lib/state/thread-store.js";

guardChildProcesses();

const BOT = "CoreBot";
const tick = () => new Promise((r) => setTimeout(r, 5));

async function until(cond, what, step = tick) {
  for (let i = 0; i < 400 && !(await cond()); i++) await step();
  assert.ok(await cond(), what);
}

/** Temp homes made by this file, removed when it is done. */
const homes = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function newHome() {
  const home = mkdtempSync(path.join(tmpdir(), "gd-codex-"));
  homes.push(home);
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  return home;
}

/** CODEX_HOME at the fake daemon, and no real `codex` to start (a test never reaches the user's daemon). */
async function withCodexHome(daemon, fn) {
  const saved = { home: process.env.CODEX_HOME, bin: process.env.GROKBOT_DISPATCHER_CODEX_BIN };
  process.env.CODEX_HOME = daemon.home;
  process.env.GROKBOT_DISPATCHER_CODEX_BIN = path.join(daemon.home, "no-codex-here");
  try {
    return await fn();
  } finally {
    for (const [k, v] of [["CODEX_HOME", saved.home], ["GROKBOT_DISPATCHER_CODEX_BIN", saved.bin]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe(`the Codex daemon connection (fixtures from codex ${CODEX_VERSION})`, () => {
  let daemon;
  beforeEach(async () => {
    daemon = await startFakeDaemon();
  });
  afterEach(() => daemon.close());

  it("speaks JSON-RPC over the daemon's WebSocket socket: initialize first, answers, errors, notifications and asks", async () => {
    const notes = [];
    const asks = [];
    daemon.handlers["thread/read"] = () => ({ thread: { id: codexUuid(1) } });
    daemon.handlers["turn/start"] = () => {
      const err = new Error("thread already has an active writer");
      err.rpcCode = -32600;
      throw err;
    };
    const conn = await openRpc({ socketPath: daemon.socketPath, onNotification: (m, p) => notes.push([m, p]), onRequest: (r) => asks.push(r) });
    await until(() => daemon.calls.length >= 2, "initialized follows the answer");
    assert.deepEqual(daemon.calls.slice(0, 2).map((c) => c.method), ["initialize", "initialized"]);
    assert.equal(daemon.calls[0].params.clientInfo.name, "grokbot-dispatcher");
    assert.equal(daemon.calls[0].params.capabilities.experimentalApi, true);
    assert.equal(conn.server.platformOs, "macos");
    assert.deepEqual(await conn.request("thread/read", { threadId: codexUuid(1) }), { thread: { id: codexUuid(1) } });
    await assert.rejects(conn.request("turn/start", {}), (e) => e.code === "codex-rejected" && e.rpcCode === -32600 && /active writer/.test(e.message));
    const ask = streamOf(codexFixture("approval-step-in")).find((m) => m.request).request;
    daemon.ask(ask.method, ask.params, ask.id);
    daemon.notify("thread/status/changed", { threadId: codexUuid(1), status: { type: "idle" } });
    await until(() => asks.length === 1 && notes.length === 1, "the ask and the notification");
    assert.equal(asks[0].method, "item/commandExecution/requestApproval");
    conn.respond(asks[0].id, { decision: "decline" });
    await until(() => daemon.responses.length === 1, "the answer reaches the daemon");
    assert.deepEqual(daemon.responses[0], { id: ask.id, result: { decision: "decline" } });
    conn.close();
  });

  it("a message over the size cap closes the connection; what was waiting fails as unreachable", async () => {
    let closed = null;
    daemon.handlers["thread/turns/list"] = (_p, c) => {
      // A frame header claiming 64 MiB.
      const head = Buffer.alloc(10);
      head[0] = 0x81;
      head[1] = 127;
      head.writeBigUInt64BE(64n * 1024n * 1024n, 2);
      c.sock.write(head);
      return new Promise(() => {});
    };
    const conn = await openRpc({ socketPath: daemon.socketPath, onClose: (r) => (closed = r) });
    await assert.rejects(conn.request("thread/turns/list", {}), (e) => e.code === "codex-unreachable" && e.outcomeUnknown === true);
    assert.match(closed, /size cap/);
  });

  it("starts the daemon when its socket isn't there, and only then; never on Windows", async () => {
    const opened = [];
    const starts = [];
    const open = async ({ socketPath }) => {
      opened.push(socketPath);
      if (opened.length === 1) throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
      return { close() {} };
    };
    const env = { CODEX_HOME: "/Users/me/.codex-test" };
    await connectDaemon({ env, openRpc: open, startDaemon: async () => (starts.push(1), "/tmp/codex-daemon-1/sock") });
    assert.deepEqual(opened, ["/Users/me/.codex-test/app-server-control/app-server-control.sock", "/tmp/codex-daemon-1/sock"]);
    assert.equal(starts.length, 1);
    opened.length = 0;
    await assert.rejects(connectDaemon({ env, start: false, openRpc: open, startDaemon: async () => starts.push(1) }), (e) => e.code === "codex-unreachable");
    assert.equal(starts.length, 1, "start: false never starts it");
    await assert.rejects(connectDaemon({ platform: "win32", openRpc: open, startDaemon: async () => starts.push(1) }), (e) => e.code === "codex-unsupported-platform" && /Windows/.test(e.message));
    assert.equal(starts.length, 1);
    assert.throws(() => assertSupportedPlatform("win32"), /Unix control socket/);
    assert.doesNotThrow(() => assertSupportedPlatform("linux"));
    // The last line `codex app-server daemon start` printed (0.165.0), among its log lines.
    const printed = [
      '{"timestampMs":1793264409499,"processPid":93429,"event":"process_spawned","details":{"pid":93441}}',
      '{"status":"started","backend":"pid","pid":93431,"managedCodexVersion":"0.165.0","socketPath":"/Users/me/.codex/app-server-control/app-server-control.sock","cliVersion":"0.165.0","appServerVersion":"0.165.0"}',
    ].join("\n");
    assert.equal(parseDaemonStart(printed).socketPath, "/Users/me/.codex/app-server-control/app-server-control.sock");
    assert.equal(parseDaemonStart("no json here"), null);
  });

  it("the open command joins the daemon's thread live, from its worktree", () => {
    assert.equal(resumeCommand(codexUuid(1)), `codex resume --remote unix:// ${codexUuid(1)}`);
    assert.equal(resumeCommand(codexUuid(1), { worktree: "/Users/me/src/app-wt-CoreBot-1" }), `cd /Users/me/src/app-wt-CoreBot-1 && codex resume --remote unix:// ${codexUuid(1)}`);
    assert.equal(resumeCommand(codexUuid(1), { worktree: "/Users/me/my app's wt" }), `cd '/Users/me/my app'\\''s wt' && codex resume --remote unix:// ${codexUuid(1)}`);
  });
});

describe("the Codex sandbox", () => {
  it("starts the daemon without the T3 thread that ran the launch: no Codex thread runs in it", async () => {
    const seen = [];
    const run = async (_bin, args, opts) => (seen.push({ args, env: opts.env }), { stdout: "", stderr: "" });
    await startDaemon({ env: { PATH: "/usr/bin", CODEX_HOME: "/Users/me/.codex", T3CODE_THREAD_ID: "th_1" }, run }).catch(() => {});
    assert.deepEqual(seen[0].args, ["app-server", "daemon", "start"]);
    assert.equal("T3CODE_THREAD_ID" in seen[0].env, false);
    assert.equal(seen[0].env.PATH, "/usr/bin");
    assert.equal(seen[0].env.CODEX_HOME, "/Users/me/.codex");
  });

  it("full access: the danger-full-access sandbox and approval never, so nothing asks", () => {
    const s = turnSettings({ model: "gpt-6-luna", effort: "low", runtimeMode: "full-access" });
    assert.equal(s.approvalPolicy, "never");
    assert.deepEqual(s.sandboxPolicy, { type: "dangerFullAccess" });
    assert.deepEqual(threadSandbox("full-access"), { approvalPolicy: "never", sandbox: "danger-full-access" });
  });

  it("a narrower mode (or a thread recorded without one): workspace-write without network, approvals on request, and no writable root beyond the worktree", () => {
    for (const runtimeMode of ["auto", "auto-accept-edits", "approval-required", null]) {
      assert.deepEqual(threadSandbox(runtimeMode), { approvalPolicy: "on-request", sandbox: "workspace-write" }, String(runtimeMode));
    }
    const s = turnSettings({ model: "gpt-6-luna", effort: "low", runtimeMode: "auto" });
    assert.equal(s.approvalPolicy, "on-request");
    // No git folder is made writable: a linked worktree's `commondir` or `config.worktree` would let the agent
    // choose what git runs next time outside the sandbox, so a commit asks for approval instead.
    assert.deepEqual(s.sandboxPolicy, { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false });
    assert.deepEqual([s.model, s.effort], ["gpt-6-luna", "low"]);
  });
});

describe(`the Codex feed (recorded from codex ${CODEX_VERSION})`, () => {
  const turn = codexFixture("turn-commit");
  const step = codexFixture("approval-step-in");
  const botMessage = streamOf(turn).find((m) => m.notification?.method === "item/completed" && m.notification.params.item.type === "userMessage").notification;
  const isBots = (id) => id === botMessage.params.item.clientId;

  it("the bot's prompt goes with its text (so its digest matches the sent log); the turn's end with its final message", () => {
    const events = streamOf(turn).flatMap((m) => (m.notification ? (notificationEvents(m.notification.method, m.notification.params, isBots)?.candidates ?? []) : []));
    assert.deepEqual(events.map((c) => c.event.event), ["prompt-submitted", "turn-ended"], "deltas, statuses, token usage and limits are skipped");
    assert.equal(events[0].event.prompt, botMessage.params.item.content[0].text);
    assert.equal(events[1].event.outcome, "completed");
    assert.match(events[1].event.message, /add hello/);
  });

  it("a prompt typed in `codex resume --remote` goes without its text, an approval as asked, an interrupted turn as interrupted", () => {
    const out = [];
    for (const m of streamOf(step)) {
      if (m.request) out.push(...(requestEvents(m.request.method, m.request.params)?.candidates ?? []));
      else out.push(...(notificationEvents(m.notification.method, m.notification.params, isBots)?.candidates ?? []));
    }
    assert.deepEqual(out.map((c) => c.event.event), ["approval-requested", "turn-ended", "prompt-submitted", "turn-ended"]);
    assert.deepEqual(out[0].event.approval, { kind: "command", detail: "/bin/zsh -lc 'curl -sI https://example.com | head -1'" });
    assert.equal(out[1].event.outcome, "interrupted");
    assert.equal(out[2].event.prompt, undefined, "a client id the bot never sent: the user stepping in, whatever the text");
    assert.deepEqual([out[3].event.outcome, out[3].event.message], ["completed", "hi"]);
    // Codex's own title thread: its notifications name another thread id, which no session has.
    const helper = streamOf(step).find((m) => m.notification?.method === "thread/started").notification.params.thread;
    assert.equal(helper.ephemeral, true);
    assert.equal(resolvedEvents("s", "ask:t:i:").candidates[0].event.event, "approval-resolved");
  });

  it("a catch-up from the thread's turns gives the same events, oldest first", () => {
    const listed = responseOf(step, "thread/turns/list").data.slice().reverse();
    const { candidates } = turnsEvents(codexUuid(9), listed, () => false);
    assert.ok(candidates.length >= 3);
    assert.deepEqual(new Set(candidates.map((c) => c.event.event)), new Set(["prompt-submitted", "turn-ended"]));
  });

  it("each source is reported once, and only for this backend's sessions", async () => {
    await withHome(newHome(), () => {
      const session = codexUuid(1);
      recordSession({ bot: BOT, backend: "codex", threadId: threadIdOf(session), sessionId: session, state: "idle" });
      const batch = notificationEvents(botMessage.method, { ...botMessage.params, threadId: session }, isBots);
      assert.equal(report(batch), 1);
      assert.equal(report(batch), 0, "seen before: not again");
      assert.equal(report({ ...batch, sessionId: codexUuid(2) }), 0, "a thread no session has (a helper thread)");
      assert.equal(readdirSync(hookInboxDir("codex")).length, 1);
    });
  });
});

describe("Codex usage", () => {
  it("the account's windows go into the `usage` output and the wake's usage block", () => {
    const answer = codexFixture("rate-limits").result;
    const out = usageOutput(answer);
    assert.equal(out.accounts[0].instanceId, "codex");
    assert.deepEqual(out.accounts[0].windows.map((w) => [w.id, w.label, w.kind]), [["primary", "5h", "session"], ["secondary", "7d", "weekly"]]);
    assert.equal(out.bestCodex.minRemainingPercent, Math.min(...out.accounts[0].windows.map((w) => w.remainingPercent)));
    const block = buildUsageBlock(usageAccounts(answer), { instanceId: "codex", nowMs: Date.parse("2026-10-29T09:00:00Z") });
    assert.deepEqual(block.self, { instanceId: "codex", provider: "codex" });
    assert.equal(block.codex.codex.windows.length, 2);
    assert.doesNotMatch(JSON.stringify(out), /accountId|credits/i);
  });
});

describe("the Codex read view", () => {
  const listed = responseOf(codexFixture("approval-step-in"), "thread/turns/list").data.slice().reverse();
  const rec = { threadId: "codex-x", activity: { messages: [{ text: "last words", at: "2026-10-29T09:00:00Z" }] } };

  it("tells the bot's messages from the user's by client id, and redacts secrets", () => {
    const bots = listed.flatMap((t) => t.items).find((i) => i.type === "userMessage" && /^gbd-/.test(i.clientId)).clientId;
    const turns = structuredClone(listed);
    turns.at(-1).items.push({ type: "agentMessage", id: "msg_x", text: "password=Qw3rTy9UiOp2AsDfGh7JkL", phase: "final_answer" });
    const { view, cursor } = buildCodexReadView({ turns, rec, status: { state: "idle" }, sent: { messages: new Map([[bots, BOT]]) } });
    const users = view.items.filter((i) => i.role === "user");
    assert.ok(users.some((u) => u.from === BOT) && users.some((u) => u.from === "user"));
    assert.doesNotMatch(JSON.stringify(view), /Qw3rTy9UiOp2AsDfGh7JkL/);
    assert.equal(cursor.itemId, "msg_x");
    const again = buildCodexReadView({ turns, rec, status: {}, cursor, sent: { messages: new Map() } });
    assert.deepEqual(again.view.items, [], "nothing new since the position");
  });

  it("redacts the steps too (a web search's query, a command)", () => {
    const turns = [{ id: "t1", status: "completed", startedAt: 1793264597, items: [{ type: "webSearch", id: "w1", query: "status page password=Qw3rTy9UiOp2AsDfGh7JkL" }, { type: "commandExecution", id: "c1", command: "deploy --token=Zx81Qp0LmN4vR7tY2wK9", status: "completed" }] }];
    const { view } = buildCodexReadView({ turns, rec, status: {}, steps: true, all: true });
    assert.equal(view.items.length, 2);
    assert.doesNotMatch(JSON.stringify(view), /Qw3rTy9UiOp2AsDfGh7JkL|Zx81Qp0LmN4vR7tY2wK9/);
  });

  it("--role: only that side's messages; --last counts only them, and what a role hides is reported", () => {
    const turns = [
      { id: "t1", status: "completed", startedAt: 1793264597, items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "one" }] }, { type: "agentMessage", id: "a1", text: "A1" }] },
      { id: "t2", status: "completed", startedAt: 1793264697, items: [{ type: "userMessage", id: "u2", content: [{ type: "text", text: "two" }] }, { type: "commandExecution", id: "c2", command: "ls", status: "completed" }, { type: "agentMessage", id: "a2", text: "A2" }, { type: "userMessage", id: "u3", content: [{ type: "text", text: "three" }] }] },
    ];
    const read = (opts) => buildCodexReadView({ turns, rec, status: {}, ...opts }).view;
    const all = read({ all: true });
    assert.deepEqual(all.items.filter((i) => i.role).map((i) => i.role), ["user", "assistant", "user", "assistant", "user"]);
    assert.equal(all.role, undefined, "no role fields without a role");
    const mine = read({ all: true, role: "assistant" });
    assert.deepEqual(mine.items.map((i) => i.text), ["A1", "A2"]);
    assert.deepEqual([mine.role, mine.hiddenByRole, mine.count], ["assistant", 3, 2]);
    // The last 1 reply is A2, though a user message follows it.
    assert.deepEqual(read({ last: 1, role: "assistant" }).items.map((i) => i.text), ["A2"]);
    assert.deepEqual(read({ last: 2, role: "assistant" }).items.map((i) => i.text), ["A1", "A2"]);
    assert.equal(read({ last: 1, role: "user" }).items[0].text, "three");
    // Steps are the agent's.
    assert.ok(read({ all: true, steps: true, role: "assistant" }).items.some((i) => i.step));
    assert.ok(!read({ all: true, steps: true, role: "user" }).items.some((i) => i.step));
    // The position still moves to the end: what the role hid is read.
    const first = buildCodexReadView({ turns, rec, status: {}, role: "assistant" });
    assert.equal(first.cursor.itemId, "u3");
  });

  it("falls back to the session's last message when the turns can't be read", () => {
    const { view } = buildCodexReadView({ turns: "garbage", rec, status: { state: "idle" } });
    assert.deepEqual(view.items.map((i) => i.text), ["last words"]);
    assert.match(view.mode, /last message/);
  });
});

describe("Codex thread ids", () => {
  it("are `codex-<uuid>`; a short id is the start of the Codex id", async () => {
    await withHome(newHome(), () => {
      const a = threadIdOf(codexUuid(1));
      const b = threadIdOf(codexUuid(2));
      recordSession({ bot: BOT, backend: "codex", threadId: a, sessionId: codexUuid(1), state: "idle" });
      recordSession({ bot: BOT, backend: "codex", threadId: b, sessionId: codexUuid(2), state: "idle" });
      const worker = openWorker({ backend: codexBackend });
      assert.equal(worker.threads.owns(a), true);
      assert.equal(worker.threads.owns(codexUuid(1)), false, "a bare UUID may be another CLI's");
      assert.equal(worker.threads.owns("thread:project:x:y"), false);
      assert.equal(resolveThreadId(a), a);
      assert.throws(() => resolveThreadId("c0de"), (e) => e.code === "thread-id-ambiguous");
      assert.equal(resolveThreadId(codexUuid(2)), b, "the Codex id alone");
      assert.equal(resolveThreadId(codexUuid(2).toUpperCase()), b, "any case");
      assert.throws(() => resolveThreadId("ffff"), (e) => e.code === "no-thread-match");
    });
  });
});

describe("Codex worktree reuse", () => {
  it("a settled or archived session lets go of its worktree; one still open holds it", async () => {
    await withHome(newHome(), async () => {
      const wt = (n) => path.join(tmpdir(), `app-wt-CoreBot-${n}`);
      recordSession({ bot: BOT, backend: "codex", threadId: threadIdOf(codexUuid(1)), sessionId: codexUuid(1), worktree: wt(1), state: "idle" });
      recordSession({ bot: BOT, backend: "codex", threadId: threadIdOf(codexUuid(2)), sessionId: codexUuid(2), worktree: wt(2), state: "idle" });
      recordSession({ bot: BOT, backend: "codex", threadId: threadIdOf(codexUuid(3)), sessionId: codexUuid(3), worktree: wt(3), state: "idle" });
      markSession(threadIdOf(codexUuid(2)), "settledAt", true);
      markSession(threadIdOf(codexUuid(3)), "archivedAt", true);
      const busy = await codexBusyWorktrees(BOT);
      assert.deepEqual([...busy.heldPaths], [normalizePathNative(wt(1))]);
      // Settled mid-turn: the settle marks it at once, but its running turn still works in the worktree.
      recordSession({ bot: BOT, backend: "codex", threadId: threadIdOf(codexUuid(4)), sessionId: codexUuid(4), worktree: wt(4), state: "busy" });
      recordSession({ bot: BOT, backend: "codex", threadId: threadIdOf(codexUuid(5)), sessionId: codexUuid(5), worktree: wt(5), state: "waiting-approval" });
      markSession(threadIdOf(codexUuid(4)), "settledAt", true);
      markSession(threadIdOf(codexUuid(5)), "settledAt", true);
      const held = await codexBusyWorktrees(BOT);
      assert.deepEqual(new Set(held.heldPaths), new Set([wt(1), wt(4), wt(5)].map(normalizePathNative)));
      const holders = await codexBackend.worktrees.holders({}, { path: wt(4) });
      assert.deepEqual((holders.holders ?? holders).map((h) => h.threadId), [threadIdOf(codexUuid(4))]);
    });
  });
});

describe("a Codex thread in the watcher (its lane fed by the daemon)", () => {
  let hook;
  let daemon;
  before(async () => {
    const posts = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        // A delivery cut short (the machine slow, the test over) is no wake.
        try {
          posts.push(JSON.parse(body));
        } catch {
          res.statusCode = 400;
        }
        res.end("{}");
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    hook = { posts, server, url: `http://127.0.0.1:${server.address().port}/wake` };
  });
  after(() => hook.server.close());
  beforeEach(async () => {
    hook.posts.length = 0;
    // The thread's status as the daemon reports it (a test moves it on as its turn goes).
    const status = { type: "active", activeFlags: [] };
    daemon = await startFakeDaemon({
      handlers: {
        "thread/resume": () => ({ thread: { status } }),
        "thread/read": () => ({ thread: { status, updatedAt: 1 } }),
        "thread/turns/list": () => ({ data: [] }),
        "thread/loaded/list": () => ({ data: [] }),
        "account/rateLimits/read": () => codexFixture("rate-limits").result,
      },
    });
  });
  afterEach(() => daemon.close());
  const setStatus = (type, activeFlags = []) => {
    daemon.handlers["thread/resume"] = () => ({ thread: { status: { type, activeFlags } } });
    daemon.handlers["thread/read"] = () => ({ thread: { status: { type, activeFlags }, updatedAt: 1 } });
  };

  it("the bot's turn, an approval (asked again on a rejoin): one wake each; the user typing in the TUI pauses it silently, as for a T3 thread", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const turn = codexFixture("turn-commit");
        const step = codexFixture("approval-step-in");
        const session = codexUuid(1);
        const threadId = threadIdOf(session);
        // Both recordings on one thread, as one session: the bot's turn, then the approval and the user's prompt.
        const onSession = (msg) => JSON.parse(JSON.stringify(msg).replaceAll(turn.messages.find((m) => m.response?.method === "thread/start").response.result.thread.id, session).replaceAll(streamOf(step).find((m) => m.request).request.params.threadId, session));
        const botItem = onSession(streamOf(turn).find((m) => m.notification?.params?.item?.type === "userMessage").notification).params.item;
        const promptId = promptDigest(botItem.content[0].text);
        writeJsonAtomic(notifyConfigPath(), { bots: { [BOT]: { url: hook.url, key: "Bearer test-key" } }, wake: { [BOT]: { wakePolicy: "all" } } });
        upsertThread({ bot: BOT,  threadId, backend: "codex", title: "fix tests", createdAt: "2026-10-29T09:00:00.000Z" });
        recordSentMessage(BOT, threadId, promptId);
        // No worktree: the stalled-turn check would look into it.
        recordSession({ bot: BOT, backend: "codex", threadId, sessionId: session, name: "CoreBot · fix tests", branch: "feat-a", state: "busy" });

        const worker = openWorker({ backend: codexBackend });
        const logs = [];
        const lane = createLane({
          worker,
          primary: false,
          status: {},
          report: () => {},
          readTracked: () => trackedThreads(),
          lateStart: true,
          startedAt: "2026-10-29T09:00:00.000Z",
          previousSeenAt: null,
          log: (event, fields = {}) => logs.push({ event, ...fields }),
          canSend: () => true,
          ownsState: () => true,
          excludePids: () => [process.pid],
          later: (ms, fn) => setTimeout(fn, ms).unref(),
          now: recordedClock(),
        });
        lane.core.applyHttpSnapshot(await worker.events.snapshot());
        await lane.core.evaluate();
        const timers = fakeTimers();
        const stream = createCodexStream({
          timers,
          log: (event, fields = {}) => logs.push({ event, ...fields }),
          onValues: (values) => lane.core.applyStreamValues(values),
          mapThread: (t) => ({ ...t, providerInstanceId: "codex" }),
        });
        const step1 = async () => {
          await timers.advance(SESSION_TICK_MS);
          await lane.core.evaluate();
          await flush();
          await tick();
        };
        stream.start();
        await until(() => daemon.callsOf("thread/resume").length === 1 && stream.connected, "subscribed to the session", step1);
        assert.deepEqual(daemon.callsOf("thread/resume")[0], { threadId: session, excludeTurns: true });

        // The bot's turn, as the daemon reports it (the client id is the bot's sent-prompt id).
        for (const m of streamOf(turn).map(onSession)) {
          if (m.notification.params?.item?.type === "userMessage") m.notification.params.item.clientId = promptId;
          daemon.notify(m.notification.method, m.notification.params);
        }
        await until(() => hook.posts.length === 1, "the turn's end", step1);
        assert.equal(hook.posts[0].status, "completed");
        assert.equal(hook.posts[0].result.runId, `${threadId}:turn:1`);
        assert.match(hook.posts[0].result.lastMessage.text, /add hello/);
        assert.deepEqual(hook.posts[0].usage.self, { instanceId: "codex", provider: "codex" });
        assert.ok(hook.posts[0].usage.codex.codex.windows.length > 0, "usage in the wake");

        // The approval, asked twice (a rejoin asks it again), then declined in the TUI; the user types a prompt there.
        const msgs = streamOf(step).map(onSession);
        const ask = msgs.find((m) => m.request).request;
        setStatus("active", ["waitingOnApproval"]);
        daemon.ask(ask.method, ask.params, 7);
        await until(() => hook.posts.length === 2, "the approval", step1);
        assert.equal(hook.posts[1].status, "approval-pending");
        assert.match(hook.posts[1].approval.detail, /curl -sI https:\/\/example\.com/);
        daemon.ask(ask.method, ask.params, 8);
        for (let i = 0; i < 4; i++) await step1();
        assert.equal(hook.posts.length, 2, "the same approval asked again wakes nobody");
        assert.equal(findSession(threadId).state, "waiting-approval");
        for (const m of msgs) {
          if (m.request) continue;
          if (m.notification.method === "serverRequest/resolved") setStatus("active");
          const p = m.notification.method === "serverRequest/resolved" ? { ...m.notification.params, requestId: 8 } : m.notification.params;
          daemon.notify(m.notification.method, p);
          for (let i = 0; i < 3; i++) await step1();
        }
        await until(() => readTakeovers().threads[threadId]?.state === "paused", "the user stepping in", step1);
        for (let i = 0; i < 4; i++) await step1();
        assert.deepEqual(hook.posts.map((p) => p.status), ["completed", "approval-pending", "interrupted"], "no wake says so, and the user's turn wakes nobody once they stepped in");
        assert.equal(hook.posts.filter((p) => p.threadId !== threadId).length, 0, "Codex's title thread wakes nobody");
        stream.stop();
        assert.ok(!logs.some((l) => l.event === "codex-feed-failed"), JSON.stringify(logs));
      }),
    );
  });

  it("a turn the user ran in the ChatGPT app is the user stepping in, seen without the daemon loading the thread", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(5);
        const threadId = threadIdOf(session);
        const botPrompt = "fix the failing tests";
        const promptId = promptDigest(botPrompt);
        const turnOf = (id, clientId, text, answer, at) => ({
          id,
          status: "completed",
          startedAt: at,
          completedAt: at + 5,
          items: [
            { type: "userMessage", id: `${id}-u`, clientId, content: [{ type: "text", text }] },
            { type: "agentMessage", id: `${id}-a`, text: answer, phase: "final_answer" },
          ],
        });
        // The app runs the thread in its own Codex process: the daemon has it unloaded, and only its history changes.
        let turns = [turnOf("t1", promptId, botPrompt, "fixed them", 1_793_268_000)];
        let updatedAt = 1_793_268_005;
        daemon.handlers["thread/read"] = () => ({ thread: { status: { type: "notLoaded" }, updatedAt } });
        daemon.handlers["thread/turns/list"] = () => ({ data: [...turns].reverse() });
        writeJsonAtomic(notifyConfigPath(), { bots: { [BOT]: { url: hook.url, key: "Bearer test-key" } }, wake: { [BOT]: { wakePolicy: "all" } } });
        upsertThread({ bot: BOT,  threadId, backend: "codex", title: "fix tests", createdAt: "2026-10-29T09:00:00.000Z" });
        recordSentMessage(BOT, threadId, promptId);
        recordSession({ bot: BOT, backend: "codex", threadId, sessionId: session, name: "CoreBot · fix tests", state: "idle" });

        const worker = openWorker({ backend: codexBackend });
        const lane = createLane({
          worker,
          primary: false,
          status: {},
          report: () => {},
          readTracked: () => trackedThreads(),
          lateStart: true,
          startedAt: "2026-10-29T09:00:00.000Z",
          previousSeenAt: null,
          log: () => {},
          canSend: () => true,
          ownsState: () => true,
          excludePids: () => [process.pid],
          later: (ms, fn) => setTimeout(fn, ms).unref(),
          now: recordedClock(),
        });
        lane.core.applyHttpSnapshot(await worker.events.snapshot());
        await lane.core.evaluate();
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: (values) => lane.core.applyStreamValues(values), mapThread: (t) => ({ ...t, providerInstanceId: "codex" }) });
        const step = async () => {
          await timers.advance(SESSION_TICK_MS);
          await lane.core.evaluate();
          await flush();
          await tick();
        };
        stream.start();
        await until(() => hook.posts.length === 1, "the bot's turn, caught up", step);
        assert.equal(hook.posts[0].status, "completed");

        // The user's turn in the app, seen first while it runs (the session busy, the daemon still without it), then ended.
        const appTurn = turnOf("t2", "app-composer-1", "also update the docs", "updated", 1_793_268_100);
        turns = [turns[0], { ...appTurn, status: "inProgress", completedAt: null, items: appTurn.items.slice(0, 1) }];
        updatedAt = 1_793_268_101;
        await until(() => findSession(threadId).state === "busy", "the user's turn running", step);
        for (let i = 0; i < 3; i++) await step();
        turns = [turns[0], appTurn];
        updatedAt = 1_793_268_105;
        await until(() => readTakeovers().threads[threadId]?.state === "paused", "the user stepping in", step);
        for (let i = 0; i < 6; i++) await step();
        assert.deepEqual(hook.posts.map((p) => p.status), ["completed"], "silently");
        assert.deepEqual(daemon.callsOf("thread/resume"), [], "the thread was never loaded in the daemon (the app has it)");
        stream.stop();
      }),
    );
  });

  it("follows only sessions that aren't stopped, and catches up on a turn that ended while it was away", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const step = codexFixture("approval-step-in");
        const listed = responseOf(step, "thread/turns/list");
        const session = codexUuid(3);
        daemon.handlers["thread/turns/list"] = () => listed;
        recordSession({ bot: BOT, backend: "codex", threadId: threadIdOf(session), sessionId: session, state: "busy" });
        recordSession({ bot: BOT, backend: "codex", threadId: threadIdOf(codexUuid(4)), sessionId: codexUuid(4), state: "stopped" });
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        stream.start();
        await until(() => stream.connected, "connected", async () => {
          await timers.advance(SESSION_TICK_MS);
          await tick();
        });
        assert.deepEqual(daemon.callsOf("thread/resume").map((p) => p.threadId), [session], "the stopped session is not followed");
        await timers.advance(SESSION_TICK_MS);
        ingestHookEvents("codex");
        const rec = findSession(threadIdOf(session));
        assert.equal(rec.activity.runStatus, "completed", "the newest listed turn ended");
        assert.ok(rec.activity.turn >= 2);
        stream.stop();
      }),
    );
  });

  it("streamed deltas on a followed session don't read the registry each", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(5);
        daemon.handlers["thread/resume"] = () => ({ thread: { status: { type: "active", activeFlags: [] } } });
        recordSession({ bot: BOT, backend: "codex", threadId: threadIdOf(session), sessionId: session, state: "busy" });
        let reads = 0;
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {}, readRegistry: () => (reads++, readSessionRegistry()) });
        stream.start();
        await until(() => stream.connected && daemon.callsOf("thread/resume").length === 1, "following the session", async () => {
          await timers.advance(SESSION_TICK_MS);
          await tick();
        });
        await tick();
        const before = reads;
        for (let i = 0; i < 20; i++) daemon.notify("item/agentMessage/delta", { threadId: session, turnId: "turn-1", itemId: "a1", delta: "x" });
        for (let i = 0; i < 4; i++) await tick();
        assert.equal(reads, before);
        stream.stop();
      }),
    );
  });
});

describe("the Codex feed's catch-up", () => {
  let daemon;
  beforeEach(async () => {
    daemon = await startFakeDaemon({ handlers: { "thread/resume": () => ({ thread: { status: { type: "active", activeFlags: [] } } }), "thread/loaded/list": () => ({ data: [] }) } });
  });
  afterEach(() => daemon.close());

  const userItem = (id, text) => ({ type: "userMessage", id, clientId: null, content: [{ type: "text", text, text_elements: [] }] });
  const drain = () => {
    for (let i = 0; i < 50 && ingestHookEvents("codex").applied > 0; i++);
  };
  const connected = async (stream, timers) =>
    until(() => stream.connected, "subscribed", async () => {
      await timers.advance(SESSION_TICK_MS);
      await tick();
    });

  it("a turn's end that comes live while the catch-up is read counts after the catch-up's prompt: one turn, ended", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(5);
        const threadId = threadIdOf(session);
        recordSession({ bot: BOT, backend: "codex", threadId, sessionId: session, state: "busy" });
        let answer;
        daemon.handlers["thread/turns/list"] = () => new Promise((resolve) => (answer = resolve));
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        stream.start();
        await until(() => answer, "the catch-up asked", async () => {
          await timers.advance(SESSION_TICK_MS);
          await tick();
        });
        // The turn ends now, live, while the list (taken when it still ran) is on its way.
        daemon.notify("turn/completed", { threadId: session, turn: { id: "turn-1", status: "completed", completedAt: 1793264603, items: [{ type: "agentMessage", id: "a1", text: "done", phase: "final_answer" }] } });
        await tick();
        answer({ data: [{ id: "turn-1", status: "inProgress", startedAt: 1793264597, items: [userItem("u1", "Fix it")] }], nextCursor: null });
        await connected(stream, timers);
        drain();
        const a = findSession(threadId).activity;
        assert.deepEqual([a.turn, a.runStatus, a.messages.at(-1).text], [1, "completed", "done"]);
        stream.stop();
      }),
    );
  });

  it("reads back page by page to the last turn it reported, so no turn ended while it was away is lost", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(6);
        const threadId = threadIdOf(session);
        recordSession({ bot: BOT, backend: "codex", threadId, sessionId: session, state: "busy" });
        const turns = Array.from({ length: 12 }, (_, i) => ({ id: `turn-${i + 1}`, status: "completed", startedAt: 1793264597 + i, completedAt: 1793264598 + i, items: [userItem(`u${i + 1}`, `step ${i + 1}`), { type: "agentMessage", id: `a${i + 1}`, text: `did ${i + 1}`, phase: "final_answer" }] }));
        const asked = [];
        daemon.handlers["thread/turns/list"] = (p) => {
          asked.push(p.cursor ?? null);
          const newest = [...turns].reverse();
          return p.cursor === "page-2" ? { data: newest.slice(10), nextCursor: null } : { data: newest.slice(0, 10), nextCursor: "page-2" };
        };
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        stream.start();
        await connected(stream, timers);
        drain();
        assert.deepEqual(asked, [null, "page-2"]);
        const a = findSession(threadId).activity;
        assert.deepEqual([a.turn, a.runStatus, a.messages.at(-1).text], [12, "completed", "did 12"]);
        stream.stop();
      }),
    );
  });
});

describe("Codex --wait", () => {
  it("after a send the daemon refused, the retry's prompt is still found (the session numbers it by its own count)", async () => {
    let refuse = true;
    const daemon = await startFakeDaemon({
      handlers: {
        "thread/resume": () => ({ thread: { status: { type: "idle" } } }),
        "thread/turns/list": () => ({ data: [] }),
        "turn/start": () => {
          if (refuse) {
            refuse = false;
            throw new Error("busy");
          }
          return { turn: { id: "turn-1", status: "inProgress" } };
        },
      },
    });
    try {
      await withHome(newHome(), () =>
        withCodexHome(daemon, async () => {
          const session = codexUuid(8);
          const threadId = threadIdOf(session);
          recordSession({ bot: BOT, backend: "codex", threadId, sessionId: session, state: "idle" });
          const worker = openWorker({ bot: BOT, backend: codexBackend });
          await assert.rejects(worker.turns.send(threadId, "Fix it", {}), /busy/);
          const sent = await worker.turns.send(threadId, "Fix it", {});
          assert.equal(sent.messageId, `${promptDigest("Fix it")}#2`);
          // What the watcher records from the daemon: the session's first prompt of these words, then its end.
          writeHookEvent({ backend: "codex", event: "prompt-submitted", sessionId: session, prompt: "Fix it" });
          writeHookEvent({ backend: "codex", event: "turn-ended", sessionId: session, message: "Fixed." });
          for (let i = 0; i < 3; i++) ingestHookEvents("codex");
          const turn = await worker.turns.wait(threadId, { timeoutSec: 10 });
          assert.deepEqual([turn.lastRunId, turn.lastRunStatus, turn.lastAssistantMessage], [`${threadId}:turn:1`, "completed", "Fixed."]);
        }),
      );
    } finally {
      await daemon.close();
    }
  });
});

/** A connection that answers each method from `answers` (a function or a value); records what it was sent. */
function fakeConn(answers, sent = []) {
  return {
    sent,
    connect: async () => ({
      request: async (method, params) => {
        sent.push({ method, params });
        const a = answers[method];
        return typeof a === "function" ? a(params) : (a ?? {});
      },
      respond() {},
      close() {},
    }),
  };
}

describe("Codex review fixes (round 2)", () => {
  it("a daemon connection that closes before it is up doesn't throw in the stream; it counts as a failed connect", async () => {
    const timers = fakeTimers();
    let failedConnects = 0;
    const stream = createCodexStream({
      timers,
      onValues: () => {},
      onConnectFailed: () => failedConnects++,
      readRegistry: () => ({ sequence: 1, sessions: { t: { threadId: "codex-x", bot: BOT, backend: "codex", sessionId: codexUuid(1), state: "busy" } } }),
      // As the socket does: the close comes from its own event, before initialize's answer.
      connect: ({ onClose }) =>
        new Promise((_resolve, reject) =>
          setImmediate(() => {
            onClose("closed during initialize");
            reject(Object.assign(new Error("closed during initialize"), { code: "codex-unreachable" }));
          }),
        ),
    });
    await withHome(newHome(), async () => {
      stream.start();
      await timers.advance(SESSION_TICK_MS);
      await flush();
    });
    stream.stop();
    assert.ok(failedConnects >= 1);
  });

  it("a daemon that takes the connection and drops it again is reconnected with a growing wait, not every tick", async () => {
    const timers = fakeTimers();
    let connects = 0;
    let drops = 0;
    const stream = createCodexStream({
      timers,
      onValues: () => {},
      onDrop: () => drops++,
      readRegistry: () => ({ sequence: 1, sessions: { t: { threadId: "codex-x", bot: BOT, backend: "codex", sessionId: codexUuid(1), state: "busy" } } }),
      // Up, then closed by the daemon straight away.
      connect: async ({ onClose }) => {
        connects++;
        setImmediate(() => onClose("daemon went away"));
        return { request: () => new Promise(() => {}), respond() {}, close() {} };
      },
    });
    await withHome(newHome(), async () => {
      stream.start();
      // 30 s of sync ticks: 2 s, 4 s, 8 s, 16 s waits leave room for about 5 connects, not 30.
      for (let i = 0; i < 30_000 / SESSION_TICK_MS; i++) {
        await timers.advance(SESSION_TICK_MS);
        await flush();
      }
    });
    stream.stop();
    assert.ok(drops >= 3, `dropped ${drops} times`);
    assert.ok(connects <= 6, `connected ${connects} times in 30 s`);
  });

  it("a first turn whose answer was lost leaves the session followed; one the daemon refused stops it", async () => {
    const { wt, root } = (() => {
      const r = realpathSync(mkdtempSync(path.join(tmpdir(), "gd-codex-wt-")));
      homes.push(r);
      return { wt: r, root: r };
    })();
    assert.ok(root);
    const spec = { title: "t", modelSelection: { model: "gpt-6-luna" }, workspace: { type: "worktree", path: wt, branch: "feat" }, prompt: "go" };
    await withHome(newHome(), async () => {
      const lost = fakeConn({ "thread/start": { thread: { id: codexUuid(11) } }, "turn/start": () => Promise.reject(Object.assign(new Error("no answer"), { outcomeUnknown: true })) });
      await assert.rejects(launchThread({ bot: BOT }, spec, lost), /may have started/);
      assert.equal(findSession(threadIdOf(codexUuid(11))).state, "busy");
      const refused = fakeConn({ "thread/start": { thread: { id: codexUuid(12) } }, "turn/start": () => Promise.reject(new Error("refused")) });
      await assert.rejects(launchThread({ bot: BOT }, spec, refused), /did not start/);
      assert.equal(findSession(threadIdOf(codexUuid(12))).state, "stopped");
    });
  });

  it("a thread launched with a narrower --runtime keeps the sandbox and approvals on request, on its first turn and the next", async () => {
    const wt = realpathSync(mkdtempSync(path.join(tmpdir(), "gd-codex-wt-")));
    homes.push(wt);
    const spec = { title: "t", modelSelection: { model: "gpt-6-luna" }, runtimeMode: "auto", workspace: { type: "worktree", path: wt, branch: "feat" }, prompt: "go" };
    await withHome(newHome(), async () => {
      const conn = fakeConn({
        "thread/start": { thread: { id: codexUuid(14) } },
        "thread/resume": { thread: { status: { type: "idle" } } },
        "thread/turns/list": { data: [] },
      });
      const out = await launchThread({ bot: BOT }, spec, conn);
      assert.equal(out.runtimeMode, "auto");
      await sendPrompt({ bot: BOT }, out.threadId, "next", {}, conn);
      const start = conn.sent.find((c) => c.method === "thread/start").params;
      assert.deepEqual([start.approvalPolicy, start.sandbox], ["on-request", "workspace-write"]);
      const turns = conn.sent.filter((c) => c.method === "turn/start").map((c) => c.params);
      assert.equal(turns.length, 2);
      for (const t of turns) assert.deepEqual([t.approvalPolicy, t.sandboxPolicy.type], ["on-request", "workspaceWrite"]);
      assert.doesNotMatch(JSON.stringify(conn.sent), /danger|"never"/);
    });
  });

  it("--wait doesn't take an earlier prompt of the same words for the one it sent", async () => {
    await withHome(newHome(), async () => {
      const session = codexUuid(13);
      const threadId = threadIdOf(session);
      recordSession({ bot: BOT, backend: "codex", threadId, sessionId: session, state: "idle" });
      // The first "Run the tests" turn, seen and ended.
      recordSentMessage(BOT, threadId, promptDigest("Run the tests"));
      writeHookEvent({ backend: "codex", event: "prompt-submitted", sessionId: session, prompt: "Run the tests" });
      writeHookEvent({ backend: "codex", event: "turn-ended", sessionId: session, message: "first run" });
      for (let i = 0; i < 3; i++) ingestHookEvents("codex");
      const conn = fakeConn({ "thread/resume": { thread: { status: { type: "idle" } } }, "thread/turns/list": { data: [{ id: "turn-2", status: "completed", items: [{ type: "agentMessage", id: "a2", text: "second run", phase: "final_answer" }] }] } });
      const sent = await sendPrompt({ bot: BOT }, threadId, "Run the tests", {}, conn);
      assert.equal(sent.messageId, `${promptDigest("Run the tests")}#2`);
      // The watcher hasn't seen the second one yet: not the first turn's id, the daemon's turn instead.
      const turn = await waitForTurn({ bot: BOT }, threadId, { timeoutSec: 10 }, { ...conn, settleMs: 300 });
      assert.deepEqual([turn.lastRunId, turn.lastAssistantMessage], [null, "second run"]);
    });
  });
});

describe("Codex waits when the daemon connection drops", () => {
  /** A connection that answers `answers` and closes (its onClose called) on `drop()`. */
  const droppingConn = (answers) => {
    let onClose = () => {};
    return {
      drop: (reason) => onClose(reason),
      connect: async (listeners) => {
        onClose = listeners.onClose ?? onClose;
        return {
          request: async (method) => answers[method] ?? {},
          respond() {},
          close() {},
        };
      },
    };
  };

  it("--wait fails at once with codex-unreachable, not at its timeout", async () => {
    await withHome(newHome(), async () => {
      const session = codexUuid(23);
      const threadId = threadIdOf(session);
      recordSession({ bot: BOT, backend: "codex", threadId, sessionId: session, state: "busy" });
      const active = { thread: { status: { type: "active", activeFlags: [] } } };
      const conn = droppingConn({ "thread/read": active, "thread/resume": active });
      const started = Date.now();
      const waiting = waitForTurn({ bot: BOT }, threadId, { timeoutSec: 30 }, conn);
      setImmediate(() => conn.drop("daemon restarted"));
      await assert.rejects(waiting, (e) => e.code === "codex-unreachable" && /closed while waiting/.test(e.message));
      assert.ok(Date.now() - started < 5_000);
    });
  });

  it("compact --wait fails at once with codex-unreachable, not at its timeout", async () => {
    await withHome(newHome(), async () => {
      const session = codexUuid(24);
      const threadId = threadIdOf(session);
      recordSession({ bot: BOT, backend: "codex", threadId, sessionId: session, state: "idle" });
      const conn = droppingConn({ "thread/resume": { thread: { status: { type: "idle" } } }, "thread/turns/list": { data: [] } });
      const started = Date.now();
      const compacting = compactThread({ bot: BOT }, threadId, { wait: true, timeoutRaw: "30" }, conn);
      setImmediate(() => conn.drop("daemon restarted"));
      await assert.rejects(compacting, (e) => e.code === "codex-unreachable");
      assert.ok(Date.now() - started < 5_000);
    });
  });
});

describe("Codex review fixes (round 3)", () => {
  it("an approval replayed after the catch-up reported its turn's end is over: neither it nor its answer goes out", async () => {
    await withHome(newHome(), () => {
      const session = codexUuid(21);
      recordSession({ bot: BOT, backend: "codex", threadId: threadIdOf(session), sessionId: session, state: "busy" });
      const ask = { threadId: session, turnId: "turn-1", itemId: "exec-1", startedAtMs: 1793264757378, command: "curl -sI https://example.com" };
      assert.equal(report(turnsEvents(session, [{ id: "turn-1", status: "completed", startedAt: 1793264755, items: [{ type: "userMessage", id: "u1", clientId: null, content: [{ type: "text", text: "go", text_elements: [] }] }] }], () => false)), 2);
      assert.equal(report(requestEvents("item/commandExecution/requestApproval", ask)), 0);
      assert.equal(report(resolvedEvents(session, askKey(ask))), 0);
      assert.equal(report(resolvedEvents(session, askKey({ ...ask, itemId: "never-asked" }))), 0, "the answer to an approval never reported");
      assert.equal(report(requestEvents("item/commandExecution/requestApproval", { ...ask, turnId: "turn-2" })), 1, "a running turn's approval goes out");
      for (let i = 0; i < 5; i++) ingestHookEvents("codex");
      const a = findSession(threadIdOf(session)).activity;
      assert.deepEqual([a.turn, a.runs[0].status], [2, "completed"], "turn 1 ended; the new approval opened turn 2");
    });
  });

  it("a step is redacted before it is cut, so no part of a secret is left", () => {
    const token = "Zx81Qp0LmN4vR7tY2wK9Ab3Cd5Ef7Gh9";
    const turns = [{ id: "t1", status: "completed", startedAt: 1793264597, items: [{ type: "webSearch", id: "w1", query: `${"a ".repeat(40)}${token}` }] }];
    const { view } = buildCodexReadView({ turns, rec: {}, status: {}, steps: true, all: true });
    assert.equal(view.items.length, 1);
    assert.doesNotMatch(JSON.stringify(view), new RegExp(token.slice(0, 12)));
  });

  it("--wait finds the prompt it sent even when the daemon answered the send slowly", async () => {
    await withHome(newHome(), async () => {
      const session = codexUuid(22);
      const threadId = threadIdOf(session);
      recordSession({ bot: BOT, backend: "codex", threadId, sessionId: session, state: "idle" });
      let clock = Date.parse("2026-10-29T09:00:00.000Z");
      // A send the daemon refused first: the retry's id is one higher than the session will number it.
      recordSentMessage(BOT, threadId, promptDigest("Ship it"));
      const conn = fakeConn({
        "thread/resume": { thread: { status: { type: "idle" } } },
        "thread/turns/list": { data: [] },
        "turn/start": () => {
          clock += 3_000; // the answer came three seconds after the prompt was taken
          return { turn: { id: "turn-1" } };
        },
      });
      const sent = await sendPrompt({ bot: BOT }, threadId, "Ship it", {}, { ...conn, now: () => clock });
      assert.equal(sent.messageId, `${promptDigest("Ship it")}#2`);
      writeHookEvent({ backend: "codex", event: "prompt-submitted", sessionId: session, prompt: "Ship it", at: new Date(clock - 2_500).toISOString() });
      writeHookEvent({ backend: "codex", event: "turn-ended", sessionId: session, message: "Shipped." });
      for (let i = 0; i < 3; i++) ingestHookEvents("codex");
      const turn = await waitForTurn({ bot: BOT }, threadId, { timeoutSec: 10 }, { ...conn, settleMs: 300 });
      assert.deepEqual([turn.lastRunId, turn.lastAssistantMessage], [`${threadId}:turn:1`, "Shipped."]);
    });
  });
});

describe("Codex takeover", () => {
  it("nothing the bot sends reaches a session the user has", async () => {
    const daemon = await startFakeDaemon();
    try {
      await withHome(newHome(), () =>
        withCodexHome(daemon, async () => {
          const threadId = threadIdOf(codexUuid(1));
          recordSession({ bot: BOT, backend: "codex", threadId, sessionId: codexUuid(1), state: "idle" });
          updateTakeover(threadId, () => ({ bot: BOT, state: "taken-over", at: new Date().toISOString() }));
          const { run: send } = await import("../lib/cli/commands/send.js");
          upsertThread({ bot: BOT,  threadId, backend: "codex", createdAt: "2026-10-29T09:00:00.000Z" });
          await assert.rejects(send({ values: { bot: BOT, thread: threadId, prompt: "go on" }, flags: {}, lists: {} }), (e) => e.code === "session-taken-over");
          assert.equal(daemon.calls.length, 0, "the daemon was not even asked");
        }),
      );
    } finally {
      await daemon.close();
    }
  });

  it("a takeover that lands after the command's own check still stops the send and the compaction before the thread is loaded again", async () => {
    await withHome(newHome(), async () => {
      const threadId = threadIdOf(codexUuid(2));
      recordSession({ bot: BOT, backend: "codex", threadId, sessionId: codexUuid(2), state: "idle" });
      // The command checked before connecting; the user took the thread over (and the app has it) since.
      updateTakeover(threadId, () => ({ bot: BOT, state: "taken-over", at: new Date().toISOString() }));
      const conn = fakeConn({ "thread/resume": { thread: { status: { type: "idle" } } } });
      await assert.rejects(sendPrompt({ bot: BOT }, threadId, "go on", {}, conn), (e) => e.code === "session-taken-over");
      await assert.rejects(compactThread({ bot: BOT }, threadId, {}, conn), (e) => e.code === "session-taken-over");
      // An approval waiting: not answered, nor the thread loaded again, either.
      updateSessions((sessions) => {
        sessions[threadId].activity = { approval: { id: "req_1" } };
      });
      await assert.rejects(approveRequest({ bot: BOT }, { threadId, decision: "accept" }, { ...conn, askReplayMs: 50 }), (e) => e.code === "session-taken-over");
      assert.deepEqual(conn.sent.map((c) => c.method), [], "no thread/resume, nothing started");
      // A session the user has is never forced: --despite-takeover is for T3 threads.
      assert.throws(() => assertBotMaySendInto(threadId, { force: true }), (e) => e.code === "session-taken-over" && /never forced/.test(e.message));
      updateTakeover(threadId, () => null);
      await sendPrompt({ bot: BOT }, threadId, "go on", {}, conn);
      assert.ok(conn.sent.some((c) => c.method === "turn/start"));
    });
  });
});

describe("Codex sessions and the ChatGPT app (the daemon holds a thread it has loaded)", () => {
  let daemon;
  /** The daemon's view of the thread: its status, a goal, and whether it is loaded (archiving unloads it). */
  let thread;
  beforeEach(async () => {
    thread = { status: { type: "idle", activeFlags: [] }, goal: null, updatedAt: 1 };
    daemon = await startFakeDaemon({
      handlers: {
        "thread/read": () => ({ thread: { status: thread.status, updatedAt: thread.updatedAt } }),
        "thread/resume": () => {
          if (thread.status.type === "notLoaded") thread.status = { type: "idle", activeFlags: [] };
          return { thread: { status: thread.status } };
        },
        "thread/turns/list": () => ({ data: [] }),
        "thread/loaded/list": () => ({ data: [] }),
        "thread/goal/get": () => ({ goal: thread.goal }),
        "thread/archive": () => {
          thread.status = { type: "notLoaded" };
          return {};
        },
        "thread/unarchive": () => ({ thread: {} }),
        "account/rateLimits/read": () => codexFixture("rate-limits").result,
      },
    });
  });
  afterEach(() => daemon.close());

  const seed = (n, state) => {
    const threadId = threadIdOf(codexUuid(n));
    upsertThread({ bot: BOT,  threadId, backend: "codex", title: "fix tests", createdAt: "2026-10-29T09:00:00.000Z" });
    recordSession({ bot: BOT, backend: "codex", threadId, sessionId: codexUuid(n), state });
    return threadId;
  };
  const takeover = async (threadId) => {
    const { run } = await import("../lib/cli/commands/takeover.js");
    return run({ values: { bot: BOT, thread: threadId }, flags: {}, lists: {}, positional: [] }, "takeover");
  };
  const methods = () => daemon.calls.map((c) => c.method).filter((m) => m.startsWith("thread/") && m !== "thread/loaded/list");

  it("the watcher follows a session live only while a turn may run in it; an idle one is only looked at, never loaded", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(1);
        const threadId = seed(1, "idle");
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        const step = async () => {
          await timers.advance(SESSION_TICK_MS);
          await tick();
        };
        stream.start();
        await until(() => stream.connected && daemon.callsOf("thread/read").length > 0, "looked at", step);
        for (let i = 0; i < (2 * POLL_MS) / SESSION_TICK_MS; i++) await step();
        assert.deepEqual(daemon.callsOf("thread/resume"), [], "an idle session is not loaded");
        assert.ok(daemon.callsOf("thread/read").length >= 2, "it is looked at again");

        // The bot starts a turn: followed live from then on.
        recordSession({ bot: BOT, backend: "codex", threadId, sessionId: session, state: "busy" });
        await until(() => daemon.callsOf("thread/resume").length === 1, "followed live", step);
        // Its turn ends: no longer followed, so the daemon can let go of it.
        daemon.notify("turn/completed", { threadId: session, turn: { id: "turn-1", status: "completed", items: [], completedAt: 1_793_268_000 } });
        await until(() => {
          ingestHookEvents("codex");
          return daemon.callsOf("thread/unsubscribe").length === 1;
        }, "unfollowed once idle", step);
        assert.equal(findSession(threadId).state, "idle");
        assert.equal(daemon.callsOf("thread/resume").length, 1);
        stream.stop();
      }),
    );
  });

  it("takeover lets the daemon go of an idle thread at once, so the app can continue it, and gives the app link", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(2, "idle");
        const out = await takeover(threadId);
        assert.equal(out.takeover.state, "taken-over");
        assert.deepEqual(out.release, { released: true, appLink: `codex://threads/${codexUuid(2)}` });
        assert.deepEqual(methods(), ["thread/read", "thread/goal/get", "thread/archive", "thread/unarchive"]);
        assert.equal(thread.status.type, "notLoaded");
      }),
    );
  });

  it("a thread with a Codex goal is kept (letting go would clear the goal), and takeover says why", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        thread.goal = { objective: "ship it" };
        const threadId = seed(3, "idle");
        const out = await takeover(threadId);
        assert.equal(out.release.released, false);
        assert.equal(out.release.reason, "goal");
        assert.equal(daemon.callsOf("thread/archive").length, 0);
      }),
    );
  });

  it("taken over while its turn runs: let go of once the turn has ended, once; not at all if handed back first", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(4);
        thread.status = { type: "active", activeFlags: [] };
        const threadId = seed(4, "busy");
        const out = await takeover(threadId);
        assert.equal(out.release.released, false);
        assert.equal(out.release.pending, true);
        assert.equal(daemon.callsOf("thread/archive").length, 0, "not while the turn runs");

        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        const step = async () => {
          await timers.advance(SESSION_TICK_MS);
          ingestHookEvents("codex");
          await tick();
        };
        stream.start();
        for (let i = 0; i < 3; i++) await step();
        assert.deepEqual(daemon.callsOf("thread/resume"), [], "the user has it: never loaded by the watcher");
        // The turn ends (the user may have finished it in a `codex resume --remote`).
        thread.status = { type: "idle", activeFlags: [] };
        thread.updatedAt = 2;
        daemon.handlers["thread/turns/list"] = () => ({ data: [{ id: "turn-1", status: "completed", items: [], startedAt: 1_793_268_000, completedAt: 1_793_268_010 }] });
        await until(() => daemon.callsOf("thread/unarchive").length === 1, "let go of after the turn", step);
        assert.equal(daemon.callsOf("thread/archive").length, 1);
        assert.equal(findSession(threadId).state, "idle");
        for (let i = 0; i < (2 * POLL_MS) / SESSION_TICK_MS; i++) await step();
        assert.equal(daemon.callsOf("thread/archive").length, 1, "once");
        stream.stop();

        // Another session, handed back before its turn ended: nothing is let go of.
        const other = codexUuid(6);
        thread.status = { type: "active", activeFlags: [] };
        const otherId = seed(6, "busy");
        assert.equal((await takeover(otherId)).release.pending, true);
        updateTakeover(otherId, () => ({ bot: BOT, state: "handed-back", at: new Date().toISOString() }));
        const again = createCodexStream({ timers, onValues: () => {} });
        again.start();
        thread.status = { type: "idle", activeFlags: [] };
        for (let i = 0; i < (2 * POLL_MS) / SESSION_TICK_MS; i++) await step();
        assert.equal(daemon.callsOf("thread/archive").length, 1, "the handed-back session was not let go of");
        assert.ok(daemon.callsOf("thread/resume").some((p) => p.threadId === other), "handed back: followed live again while its turn runs");
        assert.ok(!daemon.callsOf("thread/resume").some((p) => p.threadId === session));
        again.stop();
      }),
    );
  });

  it("taken over while its turn runs, then settled: archived for good once the turn has ended, never unarchived", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        thread.status = { type: "active", activeFlags: [] };
        const threadId = seed(8, "busy");
        assert.equal((await takeover(threadId)).release.pending, true);
        // Settled while the turn runs (the user still has it: looked at, never loaded by the watcher).
        markSession(threadId, "settledAt", true);
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        const step = async () => {
          await timers.advance(SESSION_TICK_MS);
          ingestHookEvents("codex");
          await tick();
        };
        stream.start();
        await step();
        assert.equal(daemon.callsOf("thread/archive").length, 0, "not while the turn runs");
        thread.status = { type: "idle", activeFlags: [] };
        thread.updatedAt = 2;
        daemon.handlers["thread/turns/list"] = () => ({ data: [{ id: "turn-1", status: "completed", items: [], startedAt: 1_793_268_000, completedAt: 1_793_268_010 }] });
        await until(() => daemon.callsOf("thread/archive").length === 1, "archived after the turn", step);
        await until(() => !findSession(threadId).codex?.releaseAfterTurn, "the pending release is done with", step);
        for (let i = 0; i < (2 * POLL_MS) / SESSION_TICK_MS; i++) await step();
        assert.equal(daemon.callsOf("thread/archive").length, 1, "once");
        assert.equal(daemon.callsOf("thread/unarchive").length, 0, "a settled thread stays archived in the app");
        stream.stop();
      }),
    );
  });

  it("settled after a takeover, then reactivated and handed back while the release is on its way: kept (Codex review)", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        thread.status = { type: "active", activeFlags: [] };
        const threadId = seed(9, "busy");
        assert.equal((await takeover(threadId)).release.pending, true);
        markSession(threadId, "settledAt", true);
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        const step = async () => {
          await timers.advance(SESSION_TICK_MS);
          ingestHookEvents("codex");
          await tick();
        };
        let asked = false;
        const before = daemon.handlers["thread/read"];
        // Once the turn has ended, while the daemon is asked about the thread, the user reactivates it and hands it back.
        daemon.handlers["thread/read"] = (params) => {
          if (thread.status.type === "idle" && !asked) {
            asked = true;
            markSession(threadId, "settledAt", false);
            updateTakeover(threadId, () => ({ bot: BOT, state: "handed-back", at: new Date().toISOString() }));
          }
          return before(params);
        };
        try {
          stream.start();
          await step();
          thread.status = { type: "idle", activeFlags: [] };
          thread.updatedAt = 2;
          daemon.handlers["thread/turns/list"] = () => ({ data: [{ id: "turn-1", status: "completed", items: [], startedAt: 1_793_268_000, completedAt: 1_793_268_010 }] });
          await until(() => asked, "the release looked at the thread", step);
          for (let i = 0; i < 3; i++) await step();
          assert.equal(daemon.callsOf("thread/archive").length, 0, "the bot has it again: not let go of");
        } finally {
          daemon.handlers["thread/read"] = before;
          stream.stop();
        }
      }),
    );
  });

  it("a send while the app has the thread is refused as session-in-use: nothing sent, nothing in the sent log", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(7, "idle");
        daemon.handlers["thread/resume"] = () => {
          throw new Error(`thread ${codexUuid(7)} already has an active writer`);
        };
        const { run: send } = await import("../lib/cli/commands/send.js");
        await assert.rejects(send({ values: { bot: BOT, thread: threadId, prompt: "go on" }, flags: {}, lists: {}, positional: [] }), (e) => e.code === "session-in-use" && /open in another app/.test(e.message));
        assert.equal(daemon.callsOf("turn/start").length, 0);
        assert.deepEqual(readSentLog(BOT).threads[threadId]?.messages ?? [], []);
      }),
    );
  });

  it("read shows every turn since the bot's last read, even more than one page of them", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(15, "idle");
        // 15 turns; the daemon answers the newest `limit` of them, newest first.
        const all = Array.from({ length: 15 }, (_, i) => ({
          id: `turn-${i + 1}`,
          status: "completed",
          startedAt: 1_793_268_000 + i * 60,
          completedAt: 1_793_268_030 + i * 60,
          items: [
            { type: "userMessage", id: `u${i + 1}`, clientId: null, content: [{ type: "text", text: `prompt ${i + 1}`, text_elements: [] }] },
            { type: "agentMessage", id: `a${i + 1}`, text: `answer ${i + 1}`, phase: "final_answer" },
          ],
        }));
        daemon.handlers["thread/turns/list"] = (p) => ({ data: all.slice(-p.limit).reverse() });
        const worker = openWorker({ bot: BOT, backend: codexBackend });
        const { view } = await worker.messages.read(threadId, { local: () => ({ cursor: { itemId: "a3" }, sent: { messages: new Map() } }) });
        const texts = view.items.map((e) => e.text);
        assert.equal(texts[0], "prompt 4", "from the first turn after the last read");
        assert.equal(texts.at(-1), "answer 15");
        assert.equal(texts.length, 24);
      }),
    );
  });

  it("a low-usage pause message refused as session-in-use leaves nothing in the sent log", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(14, "busy");
        daemon.handlers["thread/resume"] = () => {
          throw new Error(`thread ${codexUuid(14)} already has an active writer`);
        };
        const worker = openWorker({ bot: BOT, backend: codexBackend });
        await assert.rejects(worker.events.message(threadId, { text: "Please wrap up.", ...worker.events.messageIds() }), (e) => e.code === "session-in-use");
        assert.equal(daemon.callsOf("turn/steer").length + daemon.callsOf("turn/start").length, 0);
        assert.deepEqual(readSentLog(BOT).threads[threadId]?.messages ?? [], []);
      }),
    );
  });

  it("a low-usage pause ask finds the turn over: nothing is sent, no turn is started, nothing in the sent log", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(26, "busy");
        // The turn the ask was for has just finished.
        daemon.handlers["thread/turns/list"] = () => ({ data: [{ id: "turn-1", status: "completed", items: [], startedAt: 1_793_268_000, completedAt: 1_793_268_010 }] });
        const worker = openWorker({ bot: BOT, backend: codexBackend });
        const ids = worker.events.messageIds();
        const out = await worker.events.message(threadId, { text: "Please wrap up.", ...ids, delivery: { type: "steer" } });
        assert.deepEqual(out, { messageId: ids.messageId, turnEnded: true });
        assert.equal(daemon.callsOf("turn/steer").length + daemon.callsOf("turn/start").length, 0, "never a turn of its own on a finished thread");
        assert.deepEqual(readSentLog(BOT).threads[threadId]?.messages ?? [], []);
      }),
    );
  });

  it("a thread followed because the daemon said a turn ran there is no longer followed once that turn has ended", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(9);
        seed(9, "idle");
        thread.status = { type: "active", activeFlags: [] };
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        const step = async () => {
          await timers.advance(SESSION_TICK_MS);
          ingestHookEvents("codex");
          await tick();
        };
        stream.start();
        await until(() => daemon.callsOf("thread/resume").length === 1, "followed while the daemon says a turn runs", step);
        thread.status = { type: "idle", activeFlags: [] };
        daemon.notify("thread/status/changed", { threadId: session, status: { type: "idle" } });
        daemon.notify("turn/completed", { threadId: session, turn: { id: "turn-1", status: "completed", items: [], completedAt: 1_793_268_000 } });
        await until(() => daemon.callsOf("thread/unsubscribe").length === 1, "unfollowed once the turn ended", step);
        stream.stop();
      }),
    );
  });

  it("a session taken over while the watcher is about to follow it is not loaded", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(10, "busy");
        // The user takes it over between the watcher's look and its resume.
        daemon.handlers["thread/read"] = () => {
          updateTakeover(threadId, () => ({ bot: BOT, state: "taken-over", at: new Date().toISOString() }));
          return { thread: { status: { type: "idle", activeFlags: [] }, updatedAt: 1 } };
        };
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        stream.start();
        for (let i = 0; i < 4; i++) {
          await timers.advance(SESSION_TICK_MS);
          await tick();
        }
        assert.ok(daemon.callsOf("thread/read").length > 0);
        assert.deepEqual(daemon.callsOf("thread/resume"), []);
        stream.stop();
      }),
    );
  });

  it("a session stopped while the watcher is about to follow it is not loaded; one stopped during the load is let go of again", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const first = codexUuid(13);
        const firstId = seed(13, "busy");
        const second = codexUuid(14);
        const secondId = seed(14, "busy");
        // `stop` runs between the watcher's look and its resume (the first), or while the resume is answered (the second).
        daemon.handlers["thread/read"] = (p) => {
          if (p.threadId === first) recordSession({ bot: BOT, backend: "codex", threadId: firstId, sessionId: first, state: "stopped" });
          return { thread: { status: { type: "idle", activeFlags: [] }, updatedAt: 1 } };
        };
        daemon.handlers["thread/resume"] = (p) => {
          if (p.threadId === second) recordSession({ bot: BOT, backend: "codex", threadId: secondId, sessionId: second, state: "stopped" });
          return { thread: { status: { type: "idle", activeFlags: [] } } };
        };
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        stream.start();
        await until(() => daemon.callsOf("thread/archive").some((p) => p.threadId === second), "the second let go of again", async () => {
          await timers.advance(SESSION_TICK_MS);
          await tick();
        });
        assert.ok(!daemon.callsOf("thread/resume").some((p) => p.threadId === first), "the first is not loaded");
        assert.ok(!daemon.callsOf("thread/archive").some((p) => p.threadId === first));
        stream.stop();
      }),
    );
  });

  it("an idle status the daemon sends while the resume is answered is not overwritten by the resume's older one", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(15);
        seed(15, "busy");
        daemon.handlers["thread/resume"] = (_p, conn) => {
          conn.send({ method: "thread/status/changed", params: { threadId: session, status: { type: "idle" } } });
          return { thread: { status: { type: "active", activeFlags: [] } } };
        };
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        const step = async () => {
          await timers.advance(SESSION_TICK_MS);
          ingestHookEvents("codex");
          await tick();
        };
        stream.start();
        await until(() => stream.connected && daemon.callsOf("thread/resume").length === 1, "followed", step);
        daemon.notify("turn/completed", { threadId: session, turn: { id: "turn-1", status: "completed", items: [], completedAt: 1_793_268_000 } });
        await until(() => daemon.callsOf("thread/unsubscribe").length === 1, "unfollowed once its turn ended", step);
        stream.stop();
      }),
    );
  });

  it("a deferred release handed back while it is under way keeps the thread", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        thread.status = { type: "active", activeFlags: [] };
        const threadId = seed(11, "idle");
        assert.equal((await takeover(threadId)).release.pending, true);
        thread.status = { type: "idle", activeFlags: [] };
        // Handed back while the watcher's release reads the thread's goal.
        daemon.handlers["thread/goal/get"] = () => {
          updateTakeover(threadId, () => ({ bot: BOT, state: "handed-back", at: new Date().toISOString() }));
          return { goal: null };
        };
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        stream.start();
        await until(() => daemon.callsOf("thread/goal/get").length > 0, "the release under way", async () => {
          await timers.advance(SESSION_TICK_MS);
          await tick();
        });
        for (let i = 0; i < 4; i++) {
          await timers.advance(SESSION_TICK_MS);
          await tick();
        }
        assert.equal(daemon.callsOf("thread/archive").length, 0);
        stream.stop();
      }),
    );
  });

  it("a takeover handed back while its release is under way keeps the thread", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(16, "idle");
        daemon.handlers["thread/goal/get"] = () => {
          updateTakeover(threadId, () => ({ bot: BOT, state: "handed-back", at: new Date().toISOString() }));
          return { goal: null };
        };
        const out = await takeover(threadId);
        assert.equal(out.release.released, false);
        assert.equal(out.release.reason, "handed-back");
        assert.equal(daemon.callsOf("thread/archive").length, 0);
      }),
    );
  });

  it("a stopped session is stopped at once, and a catch-up still under way reports nothing into it", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(17);
        const threadId = seed(17, "busy");
        const out = await stopSession({ bot: BOT }, threadId, { stopReleaseWaitMs: 0 });
        assert.equal(out.stopped, true);
        assert.equal(findSession(threadId).state, "stopped", "before the watcher drains anything");
        const late = turnsEvents(session, [{ id: "turn-9", status: "completed", startedAt: 1_793_268_000, completedAt: 1_793_268_010, items: [{ type: "userMessage", id: "u9", clientId: null, content: [{ type: "text", text: "late" }] }] }], () => false);
        assert.equal(report(late), 0);
        ingestHookEvents("codex");
        assert.equal(findSession(threadId).state, "stopped");
      }),
    );
  });

  it("stop says so when the thread was archived to let go of it but not unarchived again", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(12, "idle");
        daemon.handlers["thread/unarchive"] = () => {
          throw new Error("disk full");
        };
        const out = await stopSession({ bot: BOT }, threadId, { stopReleaseWaitMs: 0 });
        assert.equal(out.stopped, true);
        assert.equal(out.released, false);
        assert.match(out.releaseError, /did not unarchive it/);
      }),
    );
  });

  it("stop lets the daemon go of the thread, so it can be opened in the app straight away", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(8, "idle");
        const out = await stopSession({ bot: BOT }, threadId, { stopReleaseWaitMs: 0 });
        assert.equal(out.stopped, true);
        assert.equal(out.released, true);
        assert.deepEqual(daemon.callsOf("thread/archive"), [{ threadId: codexUuid(8) }]);
        assert.deepEqual(daemon.callsOf("thread/unarchive"), [{ threadId: codexUuid(8) }]);
      }),
    );
  });

  /** A session with a pending approval, whose resume has the daemon ask this connection `method` again. */
  const pendingAsk = (n, method, params) => {
    const threadId = seed(n, "busy");
    writeHookEvent({ backend: "codex", event: "approval-requested", sessionId: codexUuid(n), approval: { kind: "command", detail: "curl -sI https://example.com" } });
    ingestHookEvents("codex");
    daemon.handlers["thread/resume"] = (_params, conn) => {
      conn.send({ id: 77, method, params: { threadId: codexUuid(n), ...params } });
      return { thread: { status: { type: "active", activeFlags: ["waitingOnApproval"] } } };
    };
    return threadId;
  };
  const answers = () => daemon.responses.filter((r) => r.id === 77);

  it("approve sends only a decision the request offers", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const offered = { availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["curl"] } }, "cancel"] };
        const threadId = pendingAsk(19, "item/commandExecution/requestApproval", offered);
        await assert.rejects(approveRequest({ bot: BOT }, { threadId, decision: "decline" }, { askReplayMs: 2_000 }), /offers accept, acceptWithExecpolicyAmendment, cancel for this approval, not decline/);
        assert.deepEqual(answers(), [], "nothing was sent");
        const out = await approveRequest({ bot: BOT }, { threadId, decision: "accept" }, { askReplayMs: 2_000 });
        assert.equal(out.decision, "accept");
        await until(() => answers().length === 1, "the answer reached the daemon");
        assert.deepEqual(answers()[0].result, { decision: "accept" });
      }),
    );
  });

  it("approve --all answers the one approval Codex shows, and says so (Codex review)", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = pendingAsk(27, "item/commandExecution/requestApproval", {});
        const before = answers().length;
        const out = await approveRequest({ bot: BOT }, { threadId, decision: "accept", all: true }, { askReplayMs: 2_000 });
        assert.equal(out.requestIds.length, 1);
        assert.equal(out.requestIds[0], out.requestId);
        assert.match(out.note, /one approval at a time/);
        await until(() => answers().length === before + 1, "the answer reached the daemon");
      }),
    );
  });

  it("approve refuses an ask that is a question, not an approval, instead of calling it answered", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = pendingAsk(20, "item/tool/requestUserInput", { questions: [] });
        await assert.rejects(approveRequest({ bot: BOT }, { threadId, decision: "accept" }, { askReplayMs: 2_000 }), (e) => e.code !== "already-answered" && /asking for input \(item\/tool\/requestUserInput\)/.test(e.message));
        assert.deepEqual(answers(), []);
      }),
    );
  });

  it("stop marks the session stopped before it lets the daemon go of the thread, so a watcher loading it meanwhile lets go again", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(18, "idle");
        let stateAtRelease;
        daemon.handlers["thread/archive"] = () => {
          stateAtRelease = findSession(threadId).state;
          thread.status = { type: "notLoaded" };
          return {};
        };
        const out = await stopSession({ bot: BOT }, threadId, { stopReleaseWaitMs: 0 });
        assert.equal(out.released, true);
        assert.equal(stateAtRelease, "stopped");
      }),
    );
  });

  it("stop archives the session (done for the watcher: settled, no idle reminder); the bot's next send takes that off", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(21, "idle");
        await stopSession({ bot: BOT }, threadId, { stopReleaseWaitMs: 0 });
        ingestHookEvents("codex");
        const rec = findSession(threadId);
        assert.ok(rec.archivedAt);
        assert.equal(sessionShellThread(rec).settledAt, rec.archivedAt, "settled, for the watcher");
        assert.equal((await codexBackend.threads.get({}, threadId)).archived, true);
        await sendPrompt({ bot: BOT }, threadId, "go on", {});
        assert.equal(findSession(threadId).archivedAt, undefined);
        assert.equal(findSession(threadId).state, "busy");
        assert.equal(sessionShellThread(findSession(threadId)).settledAt, null);
      }),
    );
  });

  /** Drive a stream through `seconds` of fake time, with a real tick every few seconds for the daemon's answers. */
  const run = async (timers, seconds) => {
    for (let i = 0; i < seconds; i++) {
      await timers.advance(SESSION_TICK_MS);
      if (i % 5 === 0) await tick();
    }
  };

  it("an idle session where nothing changes is looked at less and less often, up to every POLL_IDLE_MS; a change brings it back", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(22, "idle");
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        stream.start();
        await run(timers, 10 * 60);
        const reads = daemon.callsOf("thread/read").length;
        // 5 s, 10 s, 20 s… up to 5 minutes: a handful of looks in 10 minutes, not one every POLL_MS (120).
        assert.ok(reads >= 5 && reads <= 9, `looked at ${reads} times in 10 minutes`);
        await run(timers, POLL_IDLE_MS / 1000);
        assert.ok(daemon.callsOf("thread/read").length - reads <= 2, "every POLL_IDLE_MS once backed off");
        // The bot (or a hook) changes the session in the registry: looked at again within POLL_MS.
        const before = daemon.callsOf("thread/read").length;
        recordSession({ bot: BOT, backend: "codex", threadId, sessionId: codexUuid(22), name: "renamed", state: "idle" });
        await run(timers, POLL_MS / 1000 + 2);
        assert.ok(daemon.callsOf("thread/read").length > before, "looked at again soon after the change");
        stream.stop();
      }),
    );
  });

  it("a session the daemon no longer has is marked gone, its running turn ends (its one wake), and it is not looked at again", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(23);
        const threadId = seed(23, "busy");
        writeHookEvent({ backend: "codex", event: "prompt-submitted", sessionId: session, prompt: "fix tests" });
        ingestHookEvents("codex");
        daemon.handlers["thread/read"] = ({ threadId: id }) => {
          throw new Error(`thread not found: ${id}`);
        };
        const logs = [];
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {}, log: (event) => logs.push(event) });
        stream.start();
        await run(timers, 5);
        ingestHookEvents("codex");
        const rec = findSession(threadId);
        assert.ok(rec.goneAt);
        assert.equal(rec.state, "stopped");
        assert.equal(rec.activity.runStatus, "interrupted", "the turn it had running ended");
        assert.ok(sessionShellThread(rec).archivedAt, "no idle reminder for it");
        assert.equal(sessionShellThread(rec).settledAt, null, "but not settled: that end still wakes the bot");
        assert.equal(logs.filter((e) => e === "codex-session-gone").length, 1);
        const reads = daemon.callsOf("thread/read").length;
        await run(timers, 5 * 60);
        assert.equal(daemon.callsOf("thread/read").length, reads, "never looked at again");
        stream.stop();
      }),
    );
  });

  // The inbox is made unwritable with chmod, which Windows ignores and root (a container's default user) overrides.
  const modeIgnored = (process.platform === "win32" && "chmod does not lock a folder on Windows") || (process.getuid?.() === 0 && "root ignores a folder's mode");
  it("a gone session is marked only once its end is in the inbox; a failed write is tried again", { skip: modeIgnored }, async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const session = codexUuid(25);
        const threadId = seed(25, "busy");
        writeHookEvent({ backend: "codex", event: "prompt-submitted", sessionId: session, prompt: "fix tests" });
        ingestHookEvents("codex");
        daemon.handlers["thread/read"] = ({ threadId: id }) => {
          throw new Error(`thread not found: ${id}`);
        };
        // The hook inbox can't be written for now.
        const inbox = hookInboxDir("codex");
        mkdirSync(inbox, { recursive: true });
        chmodSync(inbox, 0o500);
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        try {
          stream.start();
          await run(timers, 5);
          assert.equal(findSession(threadId).goneAt, undefined, "not marked while its end couldn't be written");
          assert.equal(findSession(threadId).activity.runStatus, "running");
        } finally {
          chmodSync(inbox, 0o700);
        }
        await run(timers, 35);
        ingestHookEvents("codex");
        const rec = findSession(threadId);
        assert.ok(rec.goneAt);
        assert.equal(rec.activity.runStatus, "interrupted");
        stream.stop();
      }),
    );
  });

  it("a session the daemon keeps refusing otherwise is tried again less and less often", async () => {
    await withHome(newHome(), () =>
      withCodexHome(daemon, async () => {
        const threadId = seed(24, "idle");
        daemon.handlers["thread/read"] = () => {
          throw new Error("internal error");
        };
        const timers = fakeTimers();
        const stream = createCodexStream({ timers, onValues: () => {} });
        stream.start();
        await run(timers, 10 * 60);
        // 30 s, then 1, 2, 4, 8 minutes: 5 tries in 10 minutes, not 20.
        const tries = daemon.callsOf("thread/read").length;
        assert.ok(tries >= 4 && tries <= 6, `tried ${tries} times in 10 minutes`);
        assert.equal(findSession(threadId).goneAt, undefined, "not taken for deleted");
        stream.stop();
      }),
    );
  });
});
