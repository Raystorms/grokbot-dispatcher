// The codex backend through the CLI, end to end: each command runs as its own process against a stand-in Codex
// daemon (test/helpers/fake-codex-daemon.js, answers recorded from codex 0.165.0) and a real git worktree.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findSession } from "../lib/state/session-registry.js";
import { readSentLog } from "../lib/state/sent-log.js";
import { promptDigest } from "../lib/sessions/hook-events.js";
import { cliEnv, withHome } from "./cli-env.js";
import { BOT_ID, codexUuid } from "./fixtures.js";
import { codexFixture } from "./codex-fixtures.js";
import { startFakeDaemon } from "./helpers/fake-codex-daemon.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { botThreads } from "../lib/state/thread-store.js";

guardChildProcesses();

const BIN = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const BOT = BOT_ID;
const SESSION = codexUuid(1);
const THREAD = `codex-${SESSION}`;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Run the CLI (async: the stand-in daemon answers from this process). */
function cli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      let json = null;
      try {
        json = JSON.parse(out);
      } catch {
        /* reported below */
      }
      resolve({ code, json, out, err });
    });
  });
}

describe("the codex backend through the CLI", () => {
  let daemon;
  let root;
  let repo;
  let wt;
  let home;
  let env;
  let running = false;
  before(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "gd-codex-cli-")));
    repo = path.join(root, "app");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.email=bot@example.com", "-c", "user.name=TestBot", "commit", "-q", "--allow-empty", "-m", "init");
    wt = path.join(root, "app-wt");
    git(repo, "worktree", "add", "-q", wt, "-b", "feat");
    home = path.join(root, "home");
    mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
    daemon = await startFakeDaemon({
      handlers: {
        "model/list": () => codexFixture("model-list").result,
        "account/rateLimits/read": () => codexFixture("rate-limits").result,
        "thread/start": (p) => ({ thread: { id: SESSION, status: { type: "idle" } }, model: p.model, cwd: p.cwd }),
        "turn/start": () => {
          running = true;
          return { turn: { id: "turn-1", status: "inProgress", items: [] } };
        },
        "turn/steer": () => ({ turnId: "turn-1" }),
        "turn/interrupt": () => {
          running = false;
          return {};
        },
        "thread/resume": () => ({ thread: { id: SESSION, status: running ? { type: "active", activeFlags: [] } : { type: "idle" } } }),
        "thread/turns/list": () => ({
          data: running
            ? [{ id: "turn-1", status: "inProgress", items: [], startedAt: 1793264597 }]
            : [
                {
                  id: "turn-0",
                  status: "completed",
                  startedAt: 1793264597,
                  completedAt: 1793264603,
                  items: [
                    { type: "userMessage", id: "u1", clientId: promptDigest("Fix the failing test"), content: [{ type: "text", text: "Fix the failing test", text_elements: [] }] },
                    { type: "userMessage", id: "u2", clientId: codexUuid(7), content: [{ type: "text", text: "and also the docs", text_elements: [] }] },
                    { type: "agentMessage", id: "a1", text: "Fixed. token=Zx81Qp0LmN4vR7tY2wK9 was in the env.", phase: "final_answer" },
                  ],
                },
              ],
        }),
      },
    });
    env = cliEnv(home, { GROKBOT_DISPATCHER_BACKEND: "codex", CODEX_HOME: daemon.home, GROKBOT_DISPATCHER_CODEX_BIN: path.join(root, "no-codex-here") });
  });
  after(async () => {
    await daemon?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("refuses --fast for launch and send without starting a standalone Codex turn", async () => {
    const launch = await cli(["launch", "--fast", "--bot", BOT, "--bot-name", "CoreBot", "--model", "gpt-6-luna", "--title", "Fix", "--prompt", "Go", "--worktree", "--worktree-path", wt, "--branch", "feat"], env);
    const send = await cli(["send", "--fast", "--bot", BOT, "--thread", THREAD, "--any-thread", "--prompt", "Go"], env);
    for (const out of [launch, send]) {
      assert.equal(out.code, 1, out.out + out.err);
      assert.equal(out.json.code, "unsupported-capability");
      assert.match(out.json.error, /--fast is unavailable on the "codex" backend/);
      assert.match(out.json.hint, /Drop --fast or use a Codex thread on T3 Code/);
    }
    assert.equal(daemon.callsOf("thread/start").length, 0);
    assert.equal(daemon.callsOf("turn/start").length, 0);
  });

  it("launch refuses a launch without a worktree, an unknown model or runtime, before it starts anything", async () => {
    const base = ["launch", "--bot", BOT, "--bot-name", "CoreBot", "--model", "gpt-6-luna", "--title", "t", "--prompt", "p"];
    const local = await cli([...base, "--local"], env);
    assert.equal(local.json?.ok, false);
    assert.match(local.json.error, /runs each thread in a worktree/);
    const badModel = await cli(["launch", "--bot", BOT, "--bot-name", "CoreBot", "--model", "gpt-nope", "--title", "t", "--prompt", "p", "--worktree", "--worktree-path", wt, "--branch", "feat"], env);
    assert.match(badModel.json.error, /Unknown Codex model "gpt-nope"/);
    const badRuntime = await cli([...base, "--worktree", "--worktree-path", wt, "--branch", "feat", "--runtime", "yolo"], env);
    assert.match(badRuntime.json.error, /Invalid --runtime "yolo"/);
    assert.equal(daemon.callsOf("thread/start").length, 0);
  });

  it("launch starts a thread in the worktree on the user's daemon, with full access when asked for, and says how to open it", async () => {
    const out = await cli(["launch", "--bot", BOT, "--bot-name", "CoreBot", "--model", "gpt-6-luna", "--effort", "low", "--title", "Fix tests", "--prompt", "Fix the failing test", "--worktree", "--worktree-path", wt, "--branch", "feat", "--runtime", "full-access", "--allow-full-access"], env);
    assert.equal(out.json?.ok, true, out.out + out.err);
    assert.equal(out.json.threadId, THREAD);
    assert.equal(out.json.runtimeMode, "full-access");
    assert.equal(out.json.session.open, `cd ${wt} && codex resume --remote unix:// ${SESSION}`);
    assert.deepEqual([out.json.session.threadId, out.json.session.backend, out.json.session.sessionId], [THREAD, "codex", SESSION]);
    const [start] = daemon.callsOf("thread/start");
    // Full access: no sandbox and nothing asks.
    assert.deepEqual(start, { cwd: wt, model: "gpt-6-luna", approvalPolicy: "never", sandbox: "danger-full-access", ephemeral: false });
    assert.deepEqual(daemon.callsOf("thread/name/set"), [{ threadId: SESSION, name: "CoreBot · Fix tests" }]);
    const [turn] = daemon.callsOf("turn/start");
    assert.equal(turn.clientUserMessageId, promptDigest("Fix the failing test"));
    assert.deepEqual(turn.input, [{ type: "text", text: "Fix the failing test", text_elements: [] }]);
    assert.equal(turn.approvalPolicy, "never");
    assert.deepEqual(turn.sandboxPolicy, { type: "dangerFullAccess" });
    assert.deepEqual([turn.model, turn.effort], ["gpt-6-luna", "low"]);
    await withHome(home, () => {
      const session = findSession(THREAD);
      assert.deepEqual([session.backend, session.sessionId, session.worktree, session.branch, session.open], ["codex", SESSION, wt, "feat", out.json.session.open]);
      assert.ok(readSentLog(BOT).threads[THREAD].messages.includes(turn.clientUserMessageId), "recorded before it was sent");
      assert.equal(botThreads(BOT)[0].backend, "codex");
    });
  });

  it("send steers into the running turn, interrupt stops it, and the next send starts a turn; each with the bot's next sent-prompt id", async () => {
    const steer = await cli(["send", "--bot", BOT, "--thread", SESSION.slice(0, 8), "--prompt", "Fix the failing test"], env);
    assert.equal(steer.json?.ok, true, steer.out + steer.err);
    assert.equal(steer.json.landed, "steered");
    const [steered] = daemon.callsOf("turn/steer");
    assert.equal(steered.expectedTurnId, "turn-1");
    assert.equal(steered.clientUserMessageId, `${promptDigest("Fix the failing test")}#2`, "the same words again: numbered");
    const stop = await cli(["interrupt", "--bot", BOT, "--thread", THREAD], env);
    assert.deepEqual([stop.json?.ok, stop.json?.turnId], [true, "turn-1"], stop.out);
    assert.deepEqual(daemon.callsOf("turn/interrupt"), [{ threadId: SESSION, turnId: "turn-1" }]);
    const none = await cli(["interrupt", "--bot", BOT, "--thread", THREAD], env);
    assert.match(none.json.error, /no running turn/);
    const next = await cli(["send", "--bot", BOT, "--thread", THREAD, "--prompt", "Now the docs"], env);
    assert.equal(next.json?.landed, "started", next.out);
    assert.equal(daemon.callsOf("turn/start").at(-1).clientUserMessageId, promptDigest("Now the docs"));
    // A later turn keeps the thread's full access.
    assert.deepEqual([daemon.callsOf("turn/start").at(-1).approvalPolicy, daemon.callsOf("turn/start").at(-1).sandboxPolicy], ["never", { type: "dangerFullAccess" }]);
    await withHome(home, () => assert.ok(readSentLog(BOT).threads[THREAD].messages.includes(`${promptDigest("Fix the failing test")}#2`)));
  });

  it("read tells the bot's messages from the user's and hides secrets; usage reads the account's limits", async () => {
    running = false;
    const read = await cli(["read", "--bot", BOT, "--thread", THREAD, "--all"], env);
    assert.equal(read.json?.ok, true, read.out + read.err);
    assert.deepEqual(read.json.items.map((i) => [i.role, i.from ?? null]), [["user", BOT], ["user", "user"], ["assistant", null]]);
    assert.doesNotMatch(read.out, /Zx81Qp0LmN4vR7tY2wK9/);
    assert.equal(read.json.open, `cd ${wt} && codex resume --remote unix:// ${SESSION}`);
    const usage = await cli(["usage"], env);
    assert.equal(usage.json?.ok, true, usage.out);
    assert.equal(usage.json.accounts[0].instanceId, "codex");
    const threads = await cli(["threads", "--bot", BOT], env);
    assert.equal(threads.json.threads[0].open, read.json.open);
  });
});
