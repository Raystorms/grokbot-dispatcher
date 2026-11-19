// The claude backend end to end: the hook inputs Claude Code 2.1.312 really gave (test/fixtures/claude-2.1.312/)
// go through the `hook` command into a real watcher lane, which wakes the bot through a local webhook; and the
// CLI drives a fake `claude` binary (test/helpers/fake-claude.mjs) as it drives the real one.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BOT_ID, CLAUDE_SESSION_UUID, OTHER_CLAUDE_SESSION_UUID } from "./fixtures.js";
import { cliEnv, withHome } from "./cli-env.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { openWorker } from "../lib/backend/index.js";
import { claudeBackend } from "../lib/backend/claude/backend.js";
import { HOOKS, sessionSettings } from "../lib/backend/claude/settings.js";
import { threadIdFor } from "../lib/backend/claude/sessions.js";
import { projectDirName } from "../lib/backend/claude/transcript.js";
import { run as runHook } from "../lib/cli/commands/hook.js";
import { writeJsonAtomic } from "../lib/json-store.js";
import { notifyConfigPath } from "../lib/paths.js";
import { ingestHookEvents } from "../lib/sessions/session-feed.js";
import { promptDigest } from "../lib/sessions/hook-events.js";
import { findSession, recordSession } from "../lib/state/session-registry.js";
import { recordSentMessage } from "../lib/state/sent-log.js";
import { readTakeovers } from "../lib/state/takeover-store.js";
import { createLane } from "../lib/watcher/lane.js";
import { trackedThreads, upsertThread } from "../lib/state/thread-store.js";

guardChildProcesses();

const FIX = fileURLToPath(new URL("./fixtures/claude-2.1.312/", import.meta.url));
const FAKE = fileURLToPath(new URL("./helpers/fake-claude.mjs", import.meta.url));
const BIN = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const BOT = BOT_ID;
const THREAD = threadIdFor(CLAUDE_SESSION_UUID);
const SHORT = CLAUDE_SESSION_UUID.slice(0, 8);
const T0 = "2026-10-29T09:00:00.000Z";
const tick = () => new Promise((r) => setTimeout(r, 5));

/** The recorded hook inputs, as this test's session's. */
const hookInputs = () => JSON.parse(readFileSync(path.join(FIX, "hook-inputs.json"), "utf8").replaceAll("session-0001", CLAUDE_SESSION_UUID));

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

function openLane() {
  const worker = openWorker({ backend: claudeBackend });
  const lane = createLane({
    worker,
    primary: false,
    status: {},
    report: () => {},
    readTracked: () => trackedThreads(),
    lateStart: true,
    startedAt: T0,
    previousSeenAt: null,
    log: () => {},
    canSend: () => true,
    ownsState: () => true,
    excludePids: () => [process.pid],
    later: (ms, fn) => setTimeout(fn, ms).unref(),
  });
  /** A few of the stream's ticks (the stream itself would also ask `claude agents`, which isn't here). */
  const poll = async (n = 4) => {
    for (let i = 0; i < n; i++) {
      ingestHookEvents("claude");
      lane.core.applyHttpSnapshot(await worker.events.snapshot());
      await lane.core.evaluate();
      await tick();
    }
  };
  return { poll };
}

describe("a Claude Code session's hooks in the watcher", () => {
  let hook;
  before(async () => {
    hook = await webhook();
  });
  after(() => hook.server.close());

  it("the recorded session wakes the bot for each turn's end and the approval; the prompt the user typed pauses it silently", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-claude-lane-"));
    mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
    await withHome(home, async () => {
      writeJsonAtomic(notifyConfigPath(), { bots: { [BOT]: { url: hook.url, key: "Bearer test-key" } }, wake: { [BOT]: { wakePolicy: "all" } } });
      upsertThread({ bot: BOT,  threadId: THREAD, backend: "claude", title: "CoreBot · probe", createdAt: T0 });
      recordSession({ bot: BOT, backend: "claude", threadId: THREAD, sessionId: CLAUDE_SESSION_UUID, name: "CoreBot-probe-one", worktree: "/Users/me/work/app-wt-CoreBot-1", branch: "feat/one", open: `claude attach ${SHORT}`, startedAt: T0 });
      // The three prompts the bot sent (launch, then two follow-ups); the fourth was typed in the attached session.
      for (const input of hookInputs().filter((h) => h.hook === "UserPromptSubmit").slice(0, 3)) recordSentMessage(BOT, THREAD, promptDigest(input.input.prompt));
      const { poll } = openLane();
      await poll();
      let ran = 0;
      for (const { hook: event, input } of hookInputs()) {
        const kind = HOOKS[event];
        if (!kind) continue; // SessionStart and Notification: not installed
        const out = await runHook({ values: { backend: "claude", event: kind } }, "hook", { stdin: Readable.from([JSON.stringify(input)]) });
        assert.equal(out.sessionId, CLAUDE_SESSION_UUID);
        ran++;
        await poll(2);
      }
      assert.ok(ran >= 10);
      for (let i = 0; i < 50 && readTakeovers().threads[THREAD]?.state !== "paused"; i++) await poll(1);
      assert.equal(readTakeovers().threads[THREAD]?.state, "paused", "the user's prompt pauses it");
      assert.deepEqual(hook.posts.map((p) => p.status), ["completed", "completed", "approval-pending", "completed"], "silently");
      assert.deepEqual(hook.posts.slice(0, 2).map((p) => p.result.lastMessage.text), ["PONG-1", "PONG-2"]);
      assert.deepEqual([hook.posts[2].approval.kind, hook.posts[2].approval.detail], ["command", 'node -e "console.log(41+1)"']);
      assert.equal(hook.posts[3].result.lastMessage.text, "The output is **42**.");
    });
  });
});

describe("a turn that ends on an API error", () => {
  let hook;
  before(async () => {
    hook = await webhook();
  });
  after(() => hook.server.close());

  it("wakes the bot as failed, not completed (Claude Code's StopFailure hook)", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-claude-fail-"));
    mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
    await withHome(home, async () => {
      writeJsonAtomic(notifyConfigPath(), { bots: { [BOT]: { url: hook.url, key: "Bearer test-key" } }, wake: { [BOT]: { wakePolicy: "all" } } });
      upsertThread({ bot: BOT,  threadId: THREAD, backend: "claude", title: "CoreBot · probe", createdAt: T0 });
      recordSession({ bot: BOT, backend: "claude", threadId: THREAD, sessionId: CLAUDE_SESSION_UUID, name: "CoreBot-probe-one", startedAt: T0 });
      recordSentMessage(BOT, THREAD, promptDigest("Fix the build"));
      const { poll } = openLane();
      await poll();
      const before = hook.posts.length;
      // The hook command exactly as the session's settings run it, flags and all.
      const asInstalled = (event) => {
        const args = sessionSettings().hooks[event][0].hooks[0].args.slice(2);
        const values = {};
        for (let i = 0; i < args.length; i += 2) values[args[i].slice(2)] = args[i + 1];
        return values;
      };
      const stdin = (input) => ({ stdin: Readable.from([JSON.stringify({ session_id: CLAUDE_SESSION_UUID, ...input })]) });
      await runHook({ values: asInstalled("UserPromptSubmit") }, "hook", stdin({ prompt: "Fix the build" }));
      await poll(2);
      await runHook({ values: asInstalled("StopFailure") }, "hook", stdin({ last_assistant_message: "API Error: 529 overloaded" }));
      for (let i = 0; i < 50 && hook.posts.length === before; i++) await poll(1);
      assert.deepEqual(hook.posts.slice(before).map((p) => p.status), ["failed"]);
    });
  });
});

describe("a Claude Code permission prompt's kind", () => {
  it("is file-read for a Read, file-change for an Edit and command for Bash", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-claude-kind-"));
    mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
    await withHome(home, async () => {
      recordSession({ bot: BOT, backend: "claude", threadId: THREAD, sessionId: CLAUDE_SESSION_UUID, startedAt: T0 });
      const kinds = [];
      for (const [tool_name, tool_input] of [["Read", { file_path: "/Users/me/work/app/.env" }], ["Edit", { file_path: "/Users/me/work/app/a.js" }], ["Bash", { command: "npm test" }]]) {
        const stdin = Readable.from([JSON.stringify({ session_id: CLAUDE_SESSION_UUID, tool_name, tool_input })]);
        await runHook({ values: { backend: "claude", event: "approval-requested" } }, "hook", { stdin });
        ingestHookEvents("claude");
        kinds.push(findSession(THREAD).activity.approval.kind);
      }
      assert.deepEqual(kinds, ["file-read", "file-change", "command"]);
    });
  });
});

describe("which session a hook's event is for", () => {
  it("is the session_id in the hook's own input, whatever session the hook process's environment came from", async () => {
    // Claude Code's background service runs every session's process, and a long-running process keeps the
    // environment of whatever started it: here the hook runs with another session's variables (its id, its settings'
    // env block, a Claude Code parent), as it would under a process another session started.
    const home = mkdtempSync(path.join(tmpdir(), "gd-claude-hook-env-"));
    mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
    const other = threadIdFor(OTHER_CLAUDE_SESSION_UUID);
    await withHome(home, async () => {
      recordSession({ bot: BOT, backend: "claude", threadId: THREAD, sessionId: CLAUDE_SESSION_UUID, startedAt: T0 });
      recordSession({ bot: BOT, backend: "claude", threadId: other, sessionId: OTHER_CLAUDE_SESSION_UUID, startedAt: T0 });
      const env = cliEnv(home, { ...sessionSettings({ home: path.join(home, ".grokbot-dispatcher") }).env, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: OTHER_CLAUDE_SESSION_UUID });
      const args = sessionSettings().hooks.Stop[0].hooks[0].args.slice(1);
      const input = JSON.stringify({ session_id: CLAUDE_SESSION_UUID, hook_event_name: "Stop", last_assistant_message: "Done in the first session." });
      const out = await new Promise((resolve) => {
        const child = execFile(process.execPath, [BIN, ...args], { env, encoding: "utf8", timeout: 30_000 }, (error, stdout) => resolve({ code: error ? error.code : 0, json: JSON.parse(stdout.trim()) }));
        child.stdin.end(input);
      });
      assert.equal(out.code, 0);
      assert.equal(out.json.sessionId, CLAUDE_SESSION_UUID);
      ingestHookEvents("claude");
      assert.equal(findSession(THREAD).activity.messages.at(-1).text, "Done in the first session.");
      assert.equal(findSession(other).activity?.messages?.length ?? 0, 0, "the other session got nothing");
    });
  });
});

/** Run the CLI (no watcher) with the fake claude binary; `extra` env on top. */
function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env, encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
      let json = null;
      try {
        json = JSON.parse(stdout.trim().split("\n").pop() ?? "");
      } catch {
        json = null;
      }
      resolve({ code: error ? error.code : 0, json });
    });
  });
}

describe("the CLI on the claude backend", { skip: process.platform === "win32" ? "the fake claude binary is a POSIX script" : false }, () => {
  it("launch, read, send, stop and approve go through the claude binary, without the inherited CLAUDE* variables", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-claude-cli-"));
    const project = path.join(home, "work", "app");
    const config = path.join(home, ".claude-work");
    mkdirSync(project, { recursive: true });
    chmodSync(FAKE, 0o755);
    const log = path.join(home, "fake-claude.log");
    const state = path.join(home, "fake-claude.json");
    const env = cliEnv(home, {
      GROKBOT_DISPATCHER_BACKEND: "claude",
      GROKBOT_DISPATCHER_CLAUDE_BIN: FAKE,
      FAKE_CC_LOG: log,
      FAKE_CC_STATE: state,
      FAKE_CC_FIXTURES: FIX,
      FAKE_CC_SESSION: CLAUDE_SESSION_UUID,
      // A bot running inside a Claude Code session has these; the session it starts must not.
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_SESSION_ID: "parent",
      CLAUDE_CONFIG_DIR: config,
    });
    const calls = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));

    const launched = await runCli(["launch", "--bot", BOT, "--bot-name", "CoreBot", "--model", "haiku", "--title", "Fix tests", "--prompt", "Fix the failing test", "--local", "--project", project, "--group", "ship"], env);
    assert.equal(launched.json?.ok, true, JSON.stringify(launched.json));
    assert.equal(launched.json.threadId, THREAD);
    // Its wake group is kept with the thread: taking it out says which group it left.
    assert.equal(launched.json.group, "ship");
    const ungrouped = await runCli(["group", "--bot", BOT, "--thread", SHORT, "--off"], env);
    assert.deepEqual([ungrouped.json?.ok, ungrouped.json?.left], [true, "ship"], JSON.stringify(ungrouped.json));
    assert.deepEqual(launched.json.session, { sessionId: CLAUDE_SESSION_UUID, id: SHORT, name: "CoreBot-fix-tests", open: `claude attach ${SHORT}`, list: "claude agents" });
    const bg = calls().find((c) => c.args[0] === "--bg");
    assert.deepEqual(bg.claudeVars, ["CLAUDE_CONFIG_DIR"]);
    assert.equal(realpathSync(bg.cwd), realpathSync(project));
    assert.deepEqual(bg.args.slice(-2), ["--", "Fix the failing test"]);

    // The session's transcript, where Claude Code keeps it under the config folder.
    const dir = path.join(config, "projects", projectDirName(project));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${CLAUDE_SESSION_UUID}.jsonl`), readFileSync(path.join(FIX, "transcript.jsonl"), "utf8").replaceAll("session-0001", CLAUDE_SESSION_UUID));
    const read = await runCli(["read", SHORT, "--bot", BOT, "--last", "1"], env);
    assert.equal(read.json?.ok, true, JSON.stringify(read.json));
    assert.deepEqual(read.json.items.map((i) => i.text), ["BRANCH-B"]);
    assert.equal(read.json.session.open, `claude attach ${SHORT}`);

    // The turn ended: the session is live and idle. A follow-up stops it, then wakes it under the same id.
    const s = JSON.parse(readFileSync(state, "utf8"));
    Object.assign(s.agents[0], { status: "idle", state: "done" });
    writeFileSync(state, JSON.stringify(s));
    const before = calls().length;
    const sent = await runCli(["send", "--bot", BOT, "--thread", SHORT, "--prompt", "Now open a PR", "--key", "open-pr-1"], env);
    assert.equal(sent.json?.ok, true, JSON.stringify(sent.json));
    assert.deepEqual([sent.json.landed, sent.json.restarted], ["started", true]);
    // A retry with the same key (its reply lost) gets that output back and sends nothing; other text under it is refused.
    const sentCalls = calls().length;
    const again = await runCli(["send", "--bot", BOT, "--thread", SHORT, "--prompt", "Now open a PR", "--key", "open-pr-1"], env);
    assert.deepEqual([again.json?.ok, again.json?.replayed, again.json?.messageId], [true, true, sent.json.messageId], JSON.stringify(again.json));
    assert.equal(calls().length, sentCalls, "nothing reached Claude Code");
    const reused = await runCli(["send", "--bot", BOT, "--thread", SHORT, "--prompt", "Something else", "--key", "open-pr-1"], env);
    assert.deepEqual([reused.json?.ok, reused.json?.code], [false, "command-key-reused"], JSON.stringify(reused.json));
    const used = calls().slice(before).filter((c) => c.args[0] !== "agents").map((c) => c.args);
    assert.deepEqual(used, [["stop", SHORT], ["--resume", CLAUDE_SESSION_UUID, "--bg", "--", "Now open a PR"]]);

    const stopped = await runCli(["stop", "--bot", BOT, "--thread", THREAD], env);
    assert.deepEqual([stopped.json?.ok, stopped.json?.stopped], [true, true]);
    const approve = await runCli(["approve", "--bot", BOT, "--thread", THREAD, "--decision", "accept"], env);
    assert.equal(approve.json?.code, "unsupported-capability");
    const threads = await runCli(["threads", "--bot", BOT], env);
    assert.deepEqual(threads.json.threads.map((t) => [t.threadId, t.backend]), [[THREAD, "claude"]]);
  });

  it("T3's launch takes no --remote-control, and fails before T3 is asked anything", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-claude-t3-"));
    const out = await runCli(["launch", "--bot", BOT, "--project", "app", "--instance", "codex", "--model", "m", "--title", "t", "--prompt", "p", "--remote-control"], cliEnv(home));
    assert.equal(out.json?.ok, false);
    assert.match(out.json.error, /--remote-control is not an option of the "t3" backend/);
  });
});
