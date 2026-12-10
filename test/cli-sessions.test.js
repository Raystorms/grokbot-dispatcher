// The pieces every CLI backend shares: the session registry, hook wake intake, step-in detection and takeover for
// CLI sessions. A fake CLI backend built on them (its events group is lib/sessions/session-feed.js) runs in a real
// watcher lane that posts to a local webhook; the "CLI" reports through hook event files, as a real one's hooks do.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CAPABILITIES, openWorker, registerBackend } from "../lib/backend/index.js";
import { hookInboxDir, notifyConfigPath } from "../lib/paths.js";
import { writeJsonAtomic } from "../lib/json-store.js";
import { recordSentMessage } from "../lib/state/sent-log.js";
import { readTakeovers, updateTakeover } from "../lib/state/takeover-store.js";
import { findSession, readSessionRegistry, recordSession, sessionSummary, updateSessions } from "../lib/state/session-registry.js";
import { claimHookEvents, HOOK_DRAIN_MAX, HOOK_EVENT_MAX_BYTES, HOOK_INBOX_MAX_FILES, promptDigest, UNMATCHED_EVENT_KEEP_MS, writeHookEvent } from "../lib/sessions/hook-events.js";
import { createSessionStream, ingestHookEvents, nextSentPromptId, sessionEvents, sessionRunOrdinal } from "../lib/sessions/session-feed.js";
import { createLane } from "../lib/watcher/lane.js";
import { assertBotMaySendInto } from "../lib/state/thread-access.js";
import { run as runSend } from "../lib/cli/commands/send.js";
import { run as runCompact } from "../lib/cli/commands/compact.js";
import { run as runTakeover } from "../lib/cli/commands/takeover.js";
import { cliEnv, runCliSync, withHome } from "./cli-env.js";
import { tempHome } from "./helpers/temp.js";
import { fakeTimers } from "./helpers/fake-timers.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { trackedThreads, upsertThread } from "../lib/state/thread-store.js";

guardChildProcesses();

const BACKEND = "fakecli";
const BOT = "CoreBot";
const THREAD = "fakecli-th_1";
const SESSION = "sess_1";
const LAUNCH_PROMPT = "Fix the failing test";
const T0 = "2026-10-29T07:00:00.000Z";
const tick = () => new Promise((r) => setTimeout(r, 5));

/**
 * A CLI backend as PR-sized backends will build one: its sessions are in the registry, its watcher feed is the
 * shared session feed, and `send` hands the prompt to the "CLI", which reports it back through a hook event.
 */
function fakeCliBackend() {
  const sends = [];
  const unsupported = (group) => Object.fromEntries(CAPABILITIES[group].map((m) => [m, async () => ({})]));
  const backend = {
    name: BACKEND,
    connect: async () => ({}),
    threads: {
      ...unsupported("threads"),
      owns: (_s, id) => String(id).startsWith(`${BACKEND}-`),
      resolveId: async (_s, raw) => {
        if (findSession(raw)) return raw;
        const err = new Error(`No thread matches "${raw}".`);
        err.code = "no-thread-match";
        throw err;
      },
    },
    turns: {
      ...unsupported("turns"),
      launchOptions: () => ({ required: [] }),
      send: async (_s, threadId, text, { beforeDispatch } = {}) => {
        const messageId = nextSentPromptId(BOT, threadId, text);
        beforeDispatch?.(messageId);
        sends.push({ threadId, text });
        cli.prompt(text);
        return { messageId };
      },
      landing: async () => ({ landed: "started" }),
    },
    control: { ...unsupported("control"), compact: async (_s, threadId) => sends.push({ threadId, text: "/compact" }) },
    events: {
      ...sessionEvents(BACKEND),
      messageIds: () => ({ commandId: "c", messageId: "m" }),
      deliveryFor: () => ({ mode: "none" }),
      message: async () => {
        throw new Error("not in these tests");
      },
      worktreeSignals: async () => null,
    },
  };
  return { backend, sends };
}

/** The CLI's side: what its hooks report for the session. */
const cli = {
  prompt: (text, at) => writeHookEvent({ backend: BACKEND, event: "prompt-submitted", sessionId: SESSION, prompt: text, at }),
  approval: (detail, at) => writeHookEvent({ backend: BACKEND, event: "approval-requested", sessionId: SESSION, approval: { kind: "command", detail }, at }),
  turnEnded: (message, at) => writeHookEvent({ backend: BACKEND, event: "turn-ended", sessionId: SESSION, message, at }),
  sessionEnded: (at) => writeHookEvent({ backend: BACKEND, event: "session-ended", sessionId: SESSION, at }),
};

async function webhook() {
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
  return { posts, server, url: `http://127.0.0.1:${server.address().port}/wake` };
}

/** A bot that launched one CLI session (thread log, sent log with its launch prompt, registry), wakes to `url`. */
function launchSession(url) {
  writeJsonAtomic(notifyConfigPath(), { bots: { [BOT]: { url, key: "Bearer test-key" } }, wake: { [BOT]: { wakePolicy: "all" } } });
  upsertThread({ bot: BOT,  threadId: THREAD, backend: BACKEND, title: "fix tests", createdAt: T0 });
  recordSentMessage(BOT, THREAD, promptDigest(LAUNCH_PROMPT));
  recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, name: "CoreBot-fix-tests", worktree: "/Users/me/wt/fix", branch: "fix/tests", startedAt: T0 });
}

/**
 * The real clock, set back to just after the sessions' made-up events (T0 and the minutes after it): the watcher sees
 * their turns as just ended, whatever today's date (a day on, the idle reminder would stand in for them).
 */
function sessionClock() {
  const start = Date.now();
  return () => Date.parse(T0) + 15 * 60_000 + (Date.now() - start);
}

function openLane(backend) {
  const worker = openWorker({ backend });
  const logs = [];
  const lane = createLane({
    worker,
    primary: false,
    status: {},
    report: () => {},
    readTracked: () => trackedThreads(),
    lateStart: true,
    startedAt: T0,
    previousSeenAt: null,
    log: (event, fields = {}) => logs.push({ event, ...fields }),
    canSend: () => true,
    ownsState: () => true,
    excludePids: () => [process.pid],
    // The core's re-checks (a stall window, minutes away) must not hold the test process open.
    later: (ms, fn) => setTimeout(fn, ms).unref(),
    now: sessionClock(),
  });
  /** A few of the stream's ticks: drain the hook inbox, the sessions into the core, evaluate. */
  const poll = async () => {
    for (let i = 0; i < 4; i++) {
      ingestHookEvents(BACKEND);
      lane.core.applyHttpSnapshot(await worker.events.snapshot());
      await lane.core.evaluate();
      await tick();
    }
  };
  return { lane, worker, logs, poll };
}

async function until(cond, what) {
  for (let i = 0; i < 200 && !cond(); i++) await tick();
  assert.ok(cond(), what);
}

describe("session registry", () => {
  it("records each session with backend, ids, name, worktree, branch, start and state", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, name: "CoreBot-fix", worktree: "/Users/me/wt/fix", branch: "fix/a", startedAt: T0 });
      recordSession({ bot: "KitBot", backend: "otherc", sessionId: "sess_2", state: "idle", startedAt: "2026-10-29T08:00:00.000Z" });
      assert.deepEqual(sessionSummary(findSession(THREAD)), {
        threadId: THREAD, bot: BOT, backend: BACKEND, sessionId: SESSION, name: "CoreBot-fix", worktree: "/Users/me/wt/fix", branch: "fix/a", open: null, startedAt: T0, state: "busy", stateAt: findSession(THREAD).stateAt,
      });
      const other = findSession("sess_2");
      assert.deepEqual([other.threadId, other.backend, other.state], ["sess_2", "otherc", "idle"], "the thread id defaults to the session id");
      assert.equal(Object.keys(readSessionRegistry().sessions).length, 2);
    });
  });

  it("refuses a thread id or session id already taken, and ids that could be paths", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION });
      assert.throws(() => recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: "sess_9" }), /already/);
      assert.throws(() => recordSession({ bot: BOT, backend: BACKEND, threadId: "fakecli-th_2", sessionId: SESSION }), /already thread/);
      assert.throws(() => recordSession({ bot: BOT, backend: BACKEND, sessionId: "../../x" }), /session id/);
      assert.throws(() => recordSession({ bot: BOT, backend: "../t3", sessionId: "sess_3" }), /backend/);
      // Recording the same session again keeps it (and its start).
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, state: "idle", startedAt: "2030-01-01T00:00:00.000Z" });
      assert.equal(Object.keys(readSessionRegistry().sessions).length, 1);
      assert.equal(findSession(THREAD).state, "idle");
      assert.notEqual(findSession(THREAD).startedAt, "2030-01-01T00:00:00.000Z");
    });
  });

  it("keeps a stopped session however long ago it stopped (no session retires on a timer)", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, state: "stopped" });
      updateSessions(() => {}, { now: () => Date.now() + 31 * 24 * 3600_000 });
      updateSessions(() => {}, { now: () => Date.now() + 400 * 24 * 3600_000 });
      assert.ok(findSession(THREAD));
    });
  });
});

describe("hook event files", () => {
  it("never hold the prompt; the message and approval detail are redacted and cut", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      writeHookEvent({ backend: BACKEND, event: "prompt-submitted", sessionId: SESSION, prompt: "deploy with password=hunter2hunter2" });
      writeHookEvent({ backend: BACKEND, event: "turn-ended", sessionId: SESSION, message: `done, api_key=sk-${"x".repeat(40)} ${"y".repeat(9000)}` });
      writeHookEvent({ backend: BACKEND, event: "approval-requested", sessionId: SESSION, approval: { kind: "command", detail: `curl -H 'Authorization: ${["Bearer", "abcdefghijklmnopqrstuvwxyz0123456789"].join(" ")}' https://example.com` } });
      // What is on disk is the point here, so the files are read directly.
      const dir = hookInboxDir(BACKEND);
      const files = readdirSync(dir).sort().map((n) => readFileSync(path.join(dir, n), "utf8"));
      assert.equal(files.length, 3);
      assert.deepEqual(files.map((f) => JSON.parse(f).event), ["prompt-submitted", "turn-ended", "approval-requested"], "in the order written");
      for (const text of files) {
        assert.ok(Buffer.byteLength(text) <= HOOK_EVENT_MAX_BYTES);
        assert.doesNotMatch(text, /hunter2|sk-x{20}|abcdefghijklmnop/);
      }
      assert.equal(JSON.parse(files[0]).promptId, promptDigest("deploy with password=hunter2hunter2"));
      assert.match(JSON.parse(files[1]).message, /\[redacted\]/);
    });
  });

  it("an inbox that is full takes no more", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      const dir = hookInboxDir(BACKEND);
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < HOOK_INBOX_MAX_FILES; i++) writeFileSync(path.join(dir, `${String(1e12 + i).padStart(13, "0")}-${"0".repeat(20)}-${"0".repeat(8)}.json`), "{}");
      assert.throws(() => writeHookEvent({ backend: BACKEND, event: "session-ended", sessionId: SESSION }), (e) => e.code === "hook-inbox-full");
    });
  });

  it("broken, oversized, unknown and path-like events are dropped safely; a good one after them still applies", async () => {
    await withHome(tempHome("gd-cli-sessions-"), async () => {
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, state: "idle" });
      const dir = hookInboxDir(BACKEND);
      mkdirSync(dir, { recursive: true });
      const base = Date.now() - 1000;
      const name = (n) => `${String(base + n).padStart(13, "0")}-${String(n).padStart(20, "0")}-${"0".repeat(8)}.json`;
      const ev = (fields) => JSON.stringify({ v: 1, sessionId: SESSION, at: T0, ...fields });
      writeFileSync(path.join(dir, name(1)), "{ not json");
      writeFileSync(path.join(dir, name(2)), ev({ event: "turn-ended", message: "x".repeat(HOOK_EVENT_MAX_BYTES) }));
      writeFileSync(path.join(dir, name(3)), ev({ event: "rm-rf" }));
      writeFileSync(path.join(dir, name(4)), ev({ event: "turn-ended", sessionId: "../../../etc/passwd" }));
      writeFileSync(path.join(dir, name(5)), JSON.stringify({ v: 2, event: "turn-ended", sessionId: SESSION }));
      writeFileSync(path.join(dir, name(6)), "[1,2,3]");
      mkdirSync(path.join(dir, name(7)));
      const outside = path.join(path.dirname(dir), "outside.json");
      writeFileSync(outside, ev({ event: "session-ended" }));
      let linked = true;
      try {
        symlinkSync(outside, path.join(dir, name(8)));
      } catch {
        linked = false; // Windows without the symlink right
      }
      writeFileSync(path.join(dir, "notes.txt"), "not an event");
      // Unknown fields (a path among them) are ignored; the event itself is good.
      writeFileSync(path.join(dir, name(9)), ev({ event: "prompt-submitted", promptId: promptDigest("hi"), transcript_path: "/Users/me/.ssh/id_rsa", cwd: "/" }));
      const before = readSessionRegistry().sequence;
      const out = ingestHookEvents(BACKEND);
      assert.equal(out.applied, 1);
      assert.equal(out.dropped, linked ? 7 : 6, "the folder named like an event is not a file: left alone, never read");
      assert.equal(existsSync(outside), true, "a link is removed, never followed");
      assert.deepEqual(readdirSync(dir).sort(), [name(7), "notes.txt"].sort());
      const rec = findSession(THREAD);
      assert.equal(rec.state, "busy");
      assert.equal(readSessionRegistry().sequence, before + 1);
      assert.doesNotMatch(JSON.stringify(readSessionRegistry()), /id_rsa|transcript/);
    });
  });

  it("an event for a session not recorded yet waits a while, then is dropped", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      const t = Date.now();
      writeHookEvent({ backend: BACKEND, event: "prompt-submitted", sessionId: SESSION, prompt: LAUNCH_PROMPT }, { now: () => t });
      assert.deepEqual(ingestHookEvents(BACKEND, { now: () => t + 1000 }), { applied: 0, dropped: 0 });
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, state: "idle" });
      assert.deepEqual(ingestHookEvents(BACKEND, { now: () => t + 2000 }), { applied: 1, dropped: 0 }, "applied once its launch recorded it");
      assert.equal(findSession(THREAD).state, "busy");
      writeHookEvent({ backend: BACKEND, event: "turn-ended", sessionId: "sess_other" }, { now: () => t });
      assert.deepEqual(ingestHookEvents(BACKEND, { now: () => t + UNMATCHED_EVENT_KEEP_MS + 1 }), { applied: 0, dropped: 1 });
      assert.deepEqual(readdirSync(hookInboxDir(BACKEND)), []);
    });
  });

  it("a turn's end can say it was interrupted or failed; an approval answered elsewhere is no longer pending", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, state: "idle" });
      cli.prompt(LAUNCH_PROMPT);
      cli.approval("rm -rf build");
      ingestHookEvents(BACKEND);
      assert.equal(findSession(THREAD).state, "waiting-approval");
      writeHookEvent({ backend: BACKEND, event: "approval-resolved", sessionId: SESSION });
      ingestHookEvents(BACKEND);
      let rec = findSession(THREAD);
      assert.deepEqual([rec.state, rec.activity.approval, rec.activity.runStatus], ["busy", null, "running"], "the turn goes on");
      writeHookEvent({ backend: BACKEND, event: "turn-ended", sessionId: SESSION, outcome: "interrupted" });
      ingestHookEvents(BACKEND);
      rec = findSession(THREAD);
      assert.deepEqual([rec.state, rec.activity.runStatus], ["idle", "interrupted"]);
      const idle = findSession(THREAD);
      writeHookEvent({ backend: BACKEND, event: "approval-resolved", sessionId: SESSION });
      ingestHookEvents(BACKEND);
      assert.deepEqual([findSession(THREAD).state, findSession(THREAD).stateAt], [idle.state, idle.stateAt], "nothing pending: nothing changes");
      cli.prompt("next");
      writeHookEvent({ backend: BACKEND, event: "turn-ended", sessionId: SESSION, outcome: "exploded" });
      ingestHookEvents(BACKEND);
      assert.equal(findSession(THREAD).activity.runStatus, "completed", "an outcome it doesn't know is a plain end");
      cli.prompt("and again");
      writeHookEvent({ backend: BACKEND, event: "turn-ended", sessionId: SESSION, outcome: "failed" });
      ingestHookEvents(BACKEND);
      assert.equal(findSession(THREAD).activity.runStatus, "failed");
    });
  });

  it("events released after a failed apply come back for the next drain", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      writeHookEvent({ backend: BACKEND, event: "session-ended", sessionId: SESSION });
      const first = claimHookEvents(BACKEND);
      assert.deepEqual(first.events.map((e) => e.event), ["session-ended"]);
      first.release();
      const again = claimHookEvents(BACKEND);
      assert.deepEqual(again.events.map((e) => e.event), ["session-ended"]);
      again.commit();
      assert.deepEqual(readdirSync(hookInboxDir(BACKEND)), []);
    });
  });

  it("a claim a dead watcher left is taken again in its place, and counts once", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, state: "idle" });
      // A watcher claimed the prompt and died before writing the registry; the turn's end came after.
      cli.prompt(LAUNCH_PROMPT);
      const dead = claimHookEvents(BACKEND);
      assert.equal(dead.events.length, 1);
      cli.turnEnded("Done.");
      assert.equal(ingestHookEvents(BACKEND).applied, 2);
      const rec = findSession(THREAD);
      assert.deepEqual([rec.state, rec.activity.turn, rec.activity.runStatus], ["idle", 1, "completed"], "in order: one turn, ended");
      assert.deepEqual(readdirSync(hookInboxDir(BACKEND)), []);
    });
  });

  it("a whole drain applied and not deleted (a crash) counts once when it is taken again", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, state: "idle" });
      const dir = hookInboxDir(BACKEND);
      for (let i = 0; i < HOOK_DRAIN_MAX; i++) cli.prompt(`step ${i}`);
      const files = readdirSync(dir).map((n) => [n, readFileSync(path.join(dir, n))]);
      assert.equal(ingestHookEvents(BACKEND).applied, HOOK_DRAIN_MAX);
      const before = JSON.stringify(findSession(THREAD).activity);
      // The registry was written, then the watcher died before deleting its claims.
      for (const [n, data] of files) writeFileSync(path.join(dir, `.claim-${n}`), data);
      assert.equal(ingestHookEvents(BACKEND).applied, 0);
      assert.equal(JSON.stringify(findSession(THREAD).activity), before);
      assert.deepEqual(readdirSync(dir), []);
    });
  });

  it("folders named like events never hold up the events behind them", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, state: "idle" });
      const dir = hookInboxDir(BACKEND);
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < HOOK_DRAIN_MAX + 5; i++) mkdirSync(path.join(dir, `${String(1e12 + i).padStart(13, "0")}-${"0".repeat(20)}-${"0".repeat(8)}.json`));
      writeHookEvent({ backend: BACKEND, event: "prompt-submitted", sessionId: SESSION, prompt: "go" });
      assert.equal(ingestHookEvents(BACKEND).applied, 1);
      assert.equal(findSession(THREAD).state, "busy");
    });
  });

  it("the hook command writes the event from the hook's own JSON, never printing or keeping the prompt", () => {
    const home = tempHome("gd-cli-sessions-");
    const env = cliEnv(home);
    const hook = (args, input) => runCliSync(["hook", "--backend", BACKEND, ...args], { env, input, timeoutMs: 20_000 });
    const ok = hook(["--event", "prompt-submitted"], JSON.stringify({ session_id: SESSION, prompt: "use token=abc123abc123abc123", hook_event_name: "UserPromptSubmit" }));
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const out = JSON.parse(ok.stdout);
    assert.deepEqual({ ok: out.ok, event: out.event, sessionId: out.sessionId }, { ok: true, event: "prompt-submitted", sessionId: SESSION });
    assert.doesNotMatch(ok.stdout + ok.stderr, /abc123/);
    const approval = hook(["--event", "approval-requested"], JSON.stringify({ session_id: SESSION, tool_input: { command: "rm -rf build" } }));
    assert.equal(approval.status, 0, approval.stdout);
    const bad = hook(["--event", "nonsense", "--session", SESSION], "");
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stdout).code, "bad-hook-event");
    const noSession = hook(["--event", "turn-ended"], "not json");
    assert.equal(noSession.status, 1);
    assert.match(JSON.parse(noSession.stdout).error, /session id/);
    const dir = path.join(home, ".grokbot-dispatcher", "hook-events", BACKEND);
    const files = readdirSync(dir).map((n) => readFileSync(path.join(dir, n), "utf8"));
    assert.equal(files.length, 2);
    assert.doesNotMatch(files.join("\n"), /abc123/);
    assert.match(files.join("\n"), /"detail":"rm -rf build"/);
  });
});

describe("a CLI session in the watcher", () => {
  let hook;
  let fake;
  let unregister;
  before(async () => {
    hook = await webhook();
    fake = fakeCliBackend();
    unregister = registerBackend(fake.backend);
  });
  after(() => {
    unregister();
    hook.server.close();
  });
  beforeEach(() => {
    hook.posts.length = 0;
    fake.sends.length = 0;
  });

  it("each hook event gives the wake a T3 thread gives: approval, the turn's end with its message, a stop mid-turn", async () => {
    await withHome(tempHome("gd-cli-sessions-"), async () => {
      launchSession(hook.url);
      const { poll } = openLane(fake.backend);
      await poll();
      cli.prompt(LAUNCH_PROMPT, "2026-10-29T07:00:01.000Z");
      await poll();
      assert.deepEqual(hook.posts, [], "a turn running wakes nobody");
      assert.equal(findSession(THREAD).state, "busy");

      cli.approval("git push --force origin main", "2026-10-29T07:00:05.000Z");
      await poll();
      await until(() => hook.posts.length === 1, "an approval wake");
      assert.equal(findSession(THREAD).state, "waiting-approval");
      const approval = hook.posts[0];
      assert.equal(approval.status, "approval-pending");
      assert.equal(approval.threadId, THREAD);
      assert.equal(approval.approval.kind, "command");
      assert.match(approval.approval.detail, /git push --force/);
      assert.equal(approval.approval.risk, "high");

      cli.turnEnded("All tests pass now. token=abcdefabcdefabcdefabcdef", "2026-10-29T07:01:00.000Z");
      await poll();
      await until(() => hook.posts.length === 2, "the turn's end");
      const done = hook.posts[1];
      assert.equal(done.status, "completed");
      assert.equal(done.result.runId, `${THREAD}:turn:1`);
      assert.match(done.result.lastMessage.text, /^All tests pass now\./);
      assert.doesNotMatch(done.result.lastMessage.text, /abcdefabcdef/);
      assert.equal(done.result.branch, "fix/tests");
      assert.equal(findSession(THREAD).state, "idle");

      // The bot's next prompt is the bot's (its sent log has it), then the session ends while that turn runs.
      await runSend({ values: { bot: BOT, thread: THREAD, prompt: "Now open a PR" }, flags: {}, lists: {} });
      await poll();
      cli.sessionEnded("2026-10-29T07:03:00.000Z");
      await poll();
      await until(() => hook.posts.length === 3, "the stopped turn");
      assert.deepEqual(hook.posts.map((p) => p.status), ["approval-pending", "completed", "interrupted"]);
      assert.equal(findSession(THREAD).state, "stopped");
      assert.equal(hook.posts[2].result.runId, `${THREAD}:turn:2`);
      assert.equal(sessionRunOrdinal(hook.posts[2].result.runId), 2);
    });
  });

  it("a prompt the bot didn't send is the user stepping in: paused silently; while the user has it the bot sends nothing; handback sends nothing", async () => {
    await withHome(tempHome("gd-cli-sessions-"), async () => {
      launchSession(hook.url);
      const { poll } = openLane(fake.backend);
      await poll();
      cli.prompt(LAUNCH_PROMPT, "2026-10-29T07:00:01.000Z");
      cli.turnEnded("Done.", "2026-10-29T07:01:00.000Z");
      await poll();
      await until(() => hook.posts.length === 1, "the first turn's end");

      // The user attached to the session and typed.
      cli.prompt("actually, use the other approach", "2026-10-29T07:05:00.000Z");
      await poll();
      await until(() => readTakeovers().threads[THREAD]?.state === "paused", "paused");
      assert.equal(hook.posts.length, 1, "silently: no wake says so");

      // Paused or taken over: nothing goes into the session.
      const refused = (e) => e.code === "session-taken-over";
      await assert.rejects(runSend({ values: { bot: BOT, thread: THREAD, prompt: "carry on" }, flags: {}, lists: {} }), refused);
      const took = await runTakeover({ values: { bot: BOT, thread: THREAD }, flags: {}, positional: ["takeover"] }, "takeover");
      assert.equal(took.takeover.state, "taken-over");
      assert.deepEqual({ name: took.session.name, worktree: took.session.worktree, backend: took.session.backend }, { name: "CoreBot-fix-tests", worktree: "/Users/me/wt/fix", backend: BACKEND });
      await assert.rejects(runSend({ values: { bot: BOT, thread: THREAD, prompt: "carry on" }, flags: { "any-thread": true }, lists: {} }), refused);
      await assert.rejects(runCompact({ values: { bot: BOT, thread: THREAD }, flags: {}, lists: {} }), refused);
      assert.deepEqual(fake.sends, []);

      // The user's own turn ends while they have it: held, not sent.
      cli.turnEnded("Switched approach.", "2026-10-29T07:08:00.000Z");
      await poll();
      assert.equal(hook.posts.length, 1);

      const handed = await runTakeover({ values: { bot: BOT, thread: THREAD }, flags: {}, positional: ["handback"] }, "handback");
      assert.equal(handed.takeover.state, "handed-back");
      await poll();
      assert.equal(readTakeovers().threads[THREAD], undefined, "released");
      assert.equal(hook.posts.length, 1, "handback replays nothing");
      assert.deepEqual(fake.sends, [], "and sends nothing");

      // The bot has it again.
      await runSend({ values: { bot: BOT, thread: THREAD, prompt: "Thanks, now add a test" }, flags: {}, lists: {} });
      assert.equal(fake.sends.length, 1);
      await poll();
      cli.turnEnded("Added.", "2026-10-29T07:10:00.000Z");
      await poll();
      await until(() => hook.posts.length === 2, "the bot's next turn wakes it");
      assert.deepEqual(hook.posts.map((p) => p.status), ["completed", "completed"]);
    });
  });

  it("a turn that ended unseen behind the next one still wakes the bot", async () => {
    await withHome(tempHome("gd-cli-sessions-"), async () => {
      launchSession(hook.url);
      const { poll } = openLane(fake.backend);
      cli.prompt(LAUNCH_PROMPT, "2026-10-29T07:00:01.000Z");
      await poll();
      assert.equal(findSession(THREAD).state, "busy");
      // Its end and the bot's next prompt land in one drain: the watcher only sees turn 2 running.
      cli.turnEnded("First part done.", "2026-10-29T07:01:00.000Z");
      recordSentMessage(BOT, THREAD, nextSentPromptId(BOT, THREAD, "Now the second part"));
      cli.prompt("Now the second part", "2026-10-29T07:01:05.000Z");
      await poll();
      await until(() => hook.posts.length === 1, "turn 1's end");
      assert.equal(hook.posts[0].status, "completed");
      assert.equal(hook.posts[0].result.runId, `${THREAD}:turn:1`);
      assert.equal(hook.posts[0].result.lastMessage.text, "First part done.");
      assert.equal(readTakeovers().threads[THREAD], undefined, "the bot's own prompt");
    });
  });

  it("the user's turns while they have the session all land before a handback, so none comes out after it", async () => {
    await withHome(tempHome("gd-cli-sessions-"), async () => {
      launchSession(hook.url);
      const { poll } = openLane(fake.backend);
      cli.prompt(LAUNCH_PROMPT);
      cli.turnEnded("Done.");
      await poll();
      await until(() => hook.posts.length === 1, "the first turn's end");
      cli.prompt("let me try something");
      await poll();
      await until(() => readTakeovers().threads[THREAD]?.state === "paused", "paused");
      // Two turns of the user's land in one drain while they have it.
      cli.turnEnded("Tried.");
      cli.prompt("and one more thing");
      cli.turnEnded("Done too.");
      ingestHookEvents(BACKEND);
      assert.deepEqual([findSession(THREAD).activity.turn, findSession(THREAD).state], [3, "idle"], "all applied at once");
      await runTakeover({ values: { bot: BOT, thread: THREAD }, flags: {}, positional: ["handback"] }, "handback");
      await poll();
      await poll();
      assert.equal(readTakeovers().threads[THREAD], undefined, "not paused again");
      assert.deepEqual(hook.posts.map((p) => p.status), ["completed"]);
    });
  });

  it("a repeat after many other prompts still gets its own id", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, state: "idle" });
      recordSentMessage(BOT, THREAD, nextSentPromptId(BOT, THREAD, "continue"));
      cli.prompt("continue");
      for (let i = 0; i < 150; i++) cli.prompt(`other ${i}`);
      while (ingestHookEvents(BACKEND).applied) {
        /* drain it all */
      }
      cli.prompt("continue");
      ingestHookEvents(BACKEND);
      const prompts = findSession(THREAD).activity.prompts;
      assert.equal(prompts.at(-1).id, `${promptDigest("continue")}#2`, "the user's repeat is not the bot's id");
      assert.equal(nextSentPromptId(BOT, THREAD, "continue"), `${promptDigest("continue")}#3`);
    });
  });

  it("several turns ending between two looks each wake the bot", async () => {
    await withHome(tempHome("gd-cli-sessions-"), async () => {
      launchSession(hook.url);
      const { poll } = openLane(fake.backend);
      cli.prompt(LAUNCH_PROMPT, "2026-10-29T07:00:01.000Z");
      await poll();
      const bot = (text, at) => {
        recordSentMessage(BOT, THREAD, nextSentPromptId(BOT, THREAD, text));
        cli.prompt(text, at);
      };
      cli.turnEnded("One.", "2026-10-29T07:01:00.000Z");
      bot("Two", "2026-10-29T07:01:01.000Z");
      cli.approval("npm publish", "2026-10-29T07:01:30.000Z");
      cli.turnEnded("Two.", "2026-10-29T07:02:00.000Z");
      bot("Three", "2026-10-29T07:02:01.000Z");
      await poll();
      await until(() => hook.posts.length === 3, "both ends and the approval");
      assert.deepEqual(hook.posts.map((p) => [p.status, p.result?.runId ?? null]), [
        ["completed", `${THREAD}:turn:1`],
        ["approval-pending", null],
        ["completed", `${THREAD}:turn:2`],
      ]);
      assert.equal(findSession(THREAD).state, "busy", "turn 3 runs");
    });
  });

  it("the user typing words the bot sent before is still stepping in", async () => {
    await withHome(tempHome("gd-cli-sessions-"), async () => {
      launchSession(hook.url);
      const { poll } = openLane(fake.backend);
      await poll();
      cli.prompt(LAUNCH_PROMPT, "2026-10-29T07:00:01.000Z");
      cli.turnEnded("Done.", "2026-10-29T07:01:00.000Z");
      await poll();
      await until(() => hook.posts.length === 1, "the first turn's end");
      // The bot's send is stamped now, so what follows is too.
      await runSend({ values: { bot: BOT, thread: THREAD, prompt: "continue" }, flags: {}, lists: {} });
      cli.turnEnded("Continued.");
      await poll();
      await until(() => hook.posts.length === 2, "the bot's turn");
      assert.equal(readTakeovers().threads[THREAD], undefined);
      cli.prompt("continue");
      await poll();
      await until(() => readTakeovers().threads[THREAD]?.state === "paused", "paused");
      assert.equal(hook.posts.length, 2, "silently");
      // The user's turn ends while they have it (held); handed back, the bot saying it a third time is the bot's.
      cli.turnEnded("Continued again.");
      await poll();
      await runTakeover({ values: { bot: BOT, thread: THREAD }, flags: {}, positional: ["handback"] }, "handback");
      await poll();
      assert.equal(readTakeovers().threads[THREAD], undefined);
      await runSend({ values: { bot: BOT, thread: THREAD, prompt: "continue" }, flags: {}, lists: {} });
      cli.turnEnded("And again.");
      await poll();
      await until(() => hook.posts.length === 3, "the bot's next turn");
      assert.deepEqual(hook.posts.map((p) => p.status), ["completed", "completed", "completed"]);
      assert.equal(readTakeovers().threads[THREAD], undefined, "not taken for the user");
    });
  });

  it("the stream sends each changed session as it changes", async () => {
    await withHome(tempHome("gd-cli-sessions-"), async () => {
      recordSession({ bot: BOT, backend: BACKEND, threadId: THREAD, sessionId: SESSION, state: "idle" });
      const timers = fakeTimers();
      const got = [];
      const stream = createSessionStream({ backend: BACKEND, onValues: (v) => got.push(...v), timers, tickMs: 1000 });
      stream.start();
      assert.equal(stream.connected, true);
      assert.deepEqual(got.map((v) => v.kind), ["snapshot"]);
      assert.equal(got[0].snapshot.threads[0].id, THREAD);
      await timers.advance(1000);
      assert.equal(got.length, 1, "nothing new: nothing sent");
      cli.prompt("go");
      await timers.advance(1000);
      assert.deepEqual(got.map((v) => v.kind), ["snapshot", "thread.updated"]);
      assert.equal(got[1].thread.status, "running");
      assert.ok(got[1].sequence > got[0].snapshot.snapshotSequence);
      stream.stop();
    });
  });

  it("a T3 thread is refused once taken over, not while only paused by the user's typing", async () => {
    await withHome(tempHome("gd-cli-sessions-"), () => {
      updateTakeover("th_t3", () => ({ bot: BOT, state: "paused", at: T0 }));
      assert.doesNotThrow(() => assertBotMaySendInto("th_t3"));
      updateTakeover("th_t3", () => ({ bot: BOT, state: "taken-over", at: T0 }));
      assert.throws(() => assertBotMaySendInto("th_t3"), (e) => e.code === "session-taken-over");
      assert.doesNotThrow(() => assertBotMaySendInto("th_t3", { force: true }));
    });
  });
});
