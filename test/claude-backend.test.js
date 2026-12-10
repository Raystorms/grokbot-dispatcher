// The claude backend (Claude Code background sessions) against what the real CLI printed and wrote: the fixtures in
// test/fixtures/claude-2.1.312/ were recorded from Claude Code 2.1.312 (see its README). The CLI itself is faked
// in process here: a `run` that answers as `claude --bg`, `--resume … --bg`, `stop` and `rm` did, and a
// `listAgents` that answers as `claude agents --json` did.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLAUDE_COPY_UUID, CLAUDE_SESSION_UUID, OTHER_CLAUDE_SESSION_UUID } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { agentActivity, parseAgents } from "../lib/backend/claude/agents.js";
import { claudeEnv, isTrustRefusal, parseBackgrounded } from "../lib/backend/claude/cli.js";
import { launchSession, promptLanding, sendPrompt, stopSession, validateModel, waitForTurn, sessionName } from "../lib/backend/claude/control.js";
import { buildSessionReadView } from "../lib/backend/claude/read-view.js";
import { createClaudeStream, reconcileEvents, STATUS_POLL_MS } from "../lib/backend/claude/reconcile.js";
import { HOOKS, sessionSettings } from "../lib/backend/claude/settings.js";
import { applyHookEvent, sessionShellThread } from "../lib/sessions/session-feed.js";
import { ownsThreadId } from "../lib/backend/claude/id.js";
import { resolveBusyWorktrees, resolveThreadId, threadIdFor } from "../lib/backend/claude/sessions.js";
import { projectDirName, readTranscript, transcriptPath, TRANSCRIPT_TAIL_MAX } from "../lib/backend/claude/transcript.js";
import { claudeBackend } from "../lib/backend/claude/backend.js";
import { openWorker } from "../lib/backend/index.js";
import { findSession, markSession, recordSession, updateSessions } from "../lib/state/session-registry.js";
import { readSentLog, recordSentMessage, sentByThread } from "../lib/state/sent-log.js";
import { updateTakeover } from "../lib/state/takeover-store.js";
import { HOOK_EVENTS, claimHookEvents, promptDigest, writeHookEvent } from "../lib/sessions/hook-events.js";

const FIX = fileURLToPath(new URL("./fixtures/claude-2.1.312/", import.meta.url));
const fixture = (name) => readFileSync(path.join(FIX, name), "utf8");
const SHORT = CLAUDE_SESSION_UUID.slice(0, 8);
const THREAD = threadIdFor(CLAUDE_SESSION_UUID);
const BOT = "CoreBot";
const T0 = "2026-10-29T09:00:00.000Z";

/** A temp home with a worktree folder and, under ~/.claude, the recorded transcript as this session's. */
function newHome({ transcript = true } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-claude-"));
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  const worktree = path.join(home, "work", "app-wt-CoreBot-1");
  mkdirSync(worktree, { recursive: true });
  if (transcript) {
    const dir = path.join(home, ".claude", "projects", projectDirName(worktree));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${CLAUDE_SESSION_UUID}.jsonl`), fixture("transcript.jsonl").replaceAll("session-0001", CLAUDE_SESSION_UUID));
  }
  return { home, worktree };
}

/** Run `fn` in a temp home, with no CLAUDE_CONFIG_DIR from the developer's environment. */
async function inHome(opts, fn) {
  const { home, worktree } = newHome(opts);
  const saved = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    return await withHome(home, () => fn({ home, worktree }));
  } finally {
    if (saved !== undefined) process.env.CLAUDE_CONFIG_DIR = saved;
  }
}

/**
 * The CLI, faked from what it printed: `agent` is the session's `claude agents` entry (null: not listed yet).
 * `copy`: the next resume starts a copy (as it does while the session's process still runs).
 */
function fakeCli({ agent = null, copy = false, untrusted = false } = {}) {
  const calls = [];
  const state = { agent, copy };
  const run = async (args, opts = {}) => {
    calls.push({ args, cwd: opts.cwd });
    if (untrusted) return { code: 1, stdout: "", stderr: fixture("bg-untrusted.txt"), timedOut: false };
    if (args[0] === "--bg") {
      state.agent = { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", name: args[2], cwd: opts.cwd, state: "working", status: "busy", pid: 4242 };
      return { code: 0, stdout: fixture("bg-launch.txt"), stderr: "" };
    }
    if (args[0] === "--resume") {
      if (state.copy) return { code: 0, stdout: fixture("bg-copy.txt"), stderr: "" };
      state.agent = { ...state.agent, pid: 4243, status: "busy", state: "working" };
      return { code: 0, stdout: fixture("bg-resume.txt"), stderr: "" };
    }
    if (args[0] === "stop") {
      if (args[1] === SHORT) state.agent = { ...state.agent, pid: null, status: null, state: "stopped" };
      return { code: 0, stdout: `stopped ${args[1]}\n`, stderr: "" };
    }
    if (args[0] === "rm") return { code: 0, stdout: `removed ${args[1]}\n`, stderr: "" };
    return { code: 1, stdout: "", stderr: `unexpected: ${args.join(" ")}` };
  };
  const listAgents = async () => (state.agent ? [state.agent] : []);
  const deps = { run, listAgents, isPidAlive: () => false, afterExitMs: 0, settleMs: 50, pollMs: 1, graceMs: 0, drainMs: 0 };
  return { calls, state, deps };
}

const spec = (worktree, extra = {}) => ({
  title: "CoreBot · Fix tests",
  modelSelection: { model: "haiku" },
  runtimeMode: "auto",
  workspace: { type: "worktree", path: worktree, branch: "fix/tests" },
  prompt: "Fix the failing test",
  attachments: [],
  ...extra,
});

/** A session the bot launched, as the registry has it once launch recorded it. */
function recorded(worktree, extra = {}) {
  return recordSession({ bot: BOT, backend: "claude", threadId: THREAD, sessionId: CLAUDE_SESSION_UUID, name: "CoreBot-fix-tests", worktree, branch: "fix/tests", open: `claude attach ${SHORT}`, startedAt: T0, ...extra });
}

describe("what the CLI prints", () => {
  it("reads claude agents --json, keeping known fields and skipping what isn't a session", () => {
    const list = parseAgents(JSON.stringify([...JSON.parse(fixture("agents.json")), "junk", null, 7, { foo: 1 }]));
    assert.equal(list.length, 2);
    const [bg, interactive] = list;
    assert.deepEqual(
      { id: bg.id, sessionId: bg.sessionId, kind: bg.kind, state: bg.state, pid: bg.pid },
      { id: "5e550001", sessionId: "session-0001", kind: "background", state: "stopped", pid: null },
    );
    assert.equal(agentActivity(bg), "stopped");
    assert.equal(interactive.kind, "interactive");
    assert.throws(() => parseAgents("{}"), /list/);
    // The states the live session showed: working, waiting on a permission prompt (blocked), idle.
    assert.equal(agentActivity({ pid: 1, status: "busy", state: "working" }), "busy");
    assert.equal(agentActivity({ pid: 1, status: "waiting", state: "blocked", waitingFor: "permission prompt" }), "waiting");
    assert.equal(agentActivity({ pid: 1, status: "idle", state: "done" }), "idle");
  });

  it("reads the short id from claude --bg, and tells a copy and a trust refusal apart", () => {
    assert.deepEqual(parseBackgrounded(fixture("bg-launch.txt")), { shortId: "5e550001", name: "CoreBot-probe-one", copied: false });
    assert.deepEqual(parseBackgrounded(fixture("bg-resume.txt")), { shortId: "5e550001", name: "CoreBot-probe-one", copied: false });
    assert.deepEqual(parseBackgrounded(fixture("bg-copy.txt")), { shortId: "c0a70001", name: null, copied: true });
    assert.equal(isTrustRefusal(fixture("bg-untrusted.txt")), true);
    assert.equal(isTrustRefusal(fixture("bg-launch.txt")), false);
  });

  it("its status: ready, needs login, unreachable (timed out, or an older CLI) and not installed, within the timeout given", { skip: process.platform === "win32" }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-claude-status-"));
    const fake = (name, script) => {
      const bin = path.join(dir, name);
      writeFileSync(bin, `#!/bin/sh\n${script}\n`);
      chmodSync(bin, 0o755);
      return bin;
    };
    // What `claude auth status --json` prints, with an email and an org (made up): never in the status.
    const signedIn = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "alex@example.com", orgName: "Example" });
    const cases = [
      [fake("in", `[ "$1 $2 $3" = "auth status --json" ] && echo '${signedIn}'`), { label: "Claude Code", state: "ready", detail: "signed in (claude.ai)" }],
      [fake("out", `echo '{"loggedIn":false,"authMethod":"none"}'; exit 1`), { label: "Claude Code", state: "needs-login", hint: "Run \`claude\` and sign in (/login)." }],
      [fake("old", `echo "error: unknown command 'auth'" >&2; exit 1`), { label: "Claude Code", state: "unreachable", detail: "it didn't report its login", hint: "Update Claude Code (\`claude update\`), then look again." }],
      [path.join(dir, "missing"), { label: "Claude Code", state: "not-installed", hint: "Install Claude Code (its \`claude\` CLI), or set GROKBOT_DISPATCHER_CLAUDE_BIN to its full path." }],
    ];
    const before = process.env.GROKBOT_DISPATCHER_CLAUDE_BIN;
    try {
      for (const [bin, want] of cases) {
        process.env.GROKBOT_DISPATCHER_CLAUDE_BIN = bin;
        const got = await openWorker({ backend: claudeBackend }).health.status({ timeoutMs: 5_000 });
        assert.deepEqual(got, want, path.basename(bin));
        assert.ok(!JSON.stringify(got).includes("example.com"), "nothing of the account is kept");
      }
      process.env.GROKBOT_DISPATCHER_CLAUDE_BIN = fake("slow", "exec sleep 5");
      const started = Date.now();
      assert.equal((await openWorker({ backend: claudeBackend }).health.status({ timeoutMs: 200 })).state, "unreachable");
      assert.ok(Date.now() - started < 3_000, "within the timeout given, not the CLI's own");
    } finally {
      if (before === undefined) delete process.env.GROKBOT_DISPATCHER_CLAUDE_BIN;
      else process.env.GROKBOT_DISPATCHER_CLAUDE_BIN = before;
    }
  });

  it("drops the inherited CLAUDE* variables, but keeps the user's config folder", () => {
    // T3CODE_THREAD_ID too: a T3 launch from inside the session must not take the mode of the T3 thread that started it.
    const env = claudeEnv({ PATH: "/usr/bin", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ID: "x", claude_pid: "9", CLAUDE_CONFIG_DIR: "/Users/me/.claude-work", GROKBOT_DISPATCHER_HOME: "/Users/me/gd", T3CODE_THREAD_ID: "th_1" });
    assert.deepEqual(env, { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/Users/me/.claude-work", GROKBOT_DISPATCHER_HOME: "/Users/me/gd" });
    // The user's own provider and sign-in settings are kept, so the bot's sessions run as theirs do.
    const own = { CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CODE_OAUTH_TOKEN: "token-from-setup-token", CLAUDE_CODE_GIT_BASH_PATH: "C:\\Program Files\\Git\\bin\\bash.exe" };
    assert.deepEqual(claudeEnv({ PATH: "/usr/bin", CLAUDECODE: "1", ...own }), { PATH: "/usr/bin", ...own });
  });
});

describe("the session's transcript", () => {
  it("follows the newest branch, across a compaction, with tool steps as titles only", async () => {
    await inHome({}, ({ worktree }) => {
      const { items, compactedAt } = readTranscript({ sessionId: CLAUDE_SESSION_UUID, cwd: worktree, steps: true });
      const shown = items.map((i) => `${i.kind}:${i.text ?? i.title}`);
      assert.deepEqual(shown, [
        "user:Reply with exactly: PONG-1",
        "assistant:PONG-1",
        "user:Reply with exactly: PONG-2",
        "assistant:PONG-2",
        'user:Use the Bash tool to run exactly this command: node -e "console.log(41+1)" and then tell me the output.',
        'step:Bash: node -e "console.log(41+1)"',
        "assistant:The output is **42**.",
        "user:Reply with exactly: TYPED-BY-USER",
        "assistant:TYPED-BY-USER",
        "step:Context compacted",
        "user:Reply with exactly: BRANCH-A",
        "assistant:No response requested.",
        "user:Reply with exactly: BRANCH-B",
        "assistant:BRANCH-B",
      ]);
      // The other writer's reply hangs off the same parent on a branch that is not the newest.
      assert.ok(fixture("transcript.jsonl").includes('"text":"BRANCH-A"'));
      assert.equal(items.some((i) => i.text === "BRANCH-A"), false);
      // The tool's output (42) is never an item of its own; the compaction summary and the CLI's own lines aren't messages.
      assert.equal(items.some((i) => /^42$|Compacted|continued from a previous/.test(i.text ?? "")), false);
      assert.match(compactedAt, /^2026-10-29T09:07/);
    });
  });

  it("skips lines it can't read, redacts secrets and reads only the file's tail", async () => {
    await inHome({}, ({ home, worktree }) => {
      const file = transcriptPath({ sessionId: CLAUDE_SESSION_UUID, cwd: worktree });
      const lines = readFileSync(file, "utf8").trim().split("\n");
      const last = JSON.parse(lines.filter((l) => l.includes('"type":"user"') && l.includes("BRANCH-B"))[0]);
      const leaked = { ...last, uuid: "uuid-9001", parentUuid: JSON.parse(lines.filter((l) => l.includes('"text":"BRANCH-B"'))[0]).uuid, message: { role: "user", content: `use key sk-ant-api03-${"A".repeat(40)} now` } };
      // A huge line before the session's lines, half cut by the tail read, and junk among them.
      const padded = `${"x".repeat(TRANSCRIPT_TAIL_MAX)}\n${lines.join("\n")}\nnot json\n{"type":"brand-new-kind","uuid":"u"}\n${JSON.stringify(leaked)}\n`;
      writeFileSync(file, padded);
      const { items } = readTranscript({ sessionId: CLAUDE_SESSION_UUID, cwd: worktree });
      const newest = items.at(-1);
      assert.equal(newest.kind, "user");
      assert.doesNotMatch(newest.text, /sk-ant-api03-A{10}/);
      assert.ok(items.length > 5);
      assert.ok(home);
    });
  });

  it("is found by the session id only, never a path, and searched for when the folder name isn't the expected one", async () => {
    await inHome({}, ({ worktree }) => {
      assert.equal(transcriptPath({ sessionId: "../../etc/passwd", cwd: worktree }), null);
      const found = transcriptPath({ sessionId: CLAUDE_SESSION_UUID, cwd: "/Users/me/somewhere/else" });
      assert.ok(found?.endsWith(`${CLAUDE_SESSION_UUID}.jsonl`));
      assert.equal(readTranscript({ sessionId: OTHER_CLAUDE_SESSION_UUID, cwd: worktree }), null);
    });
  });
});

describe("hooks installed for a session", () => {
  it("run this grokbot-dispatcher's hook command for each event the watcher needs, without a shell", () => {
    const settings = sessionSettings({ nodePath: "/usr/local/bin/node", binPath: "/Users/me/gd/bin/grokbot-dispatcher.mjs", home: "/Users/me/.grokbot-dispatcher" });
    // The data folder for the hooks, and the mark `merge` refuses to run under (a thread never merges its own PR).
    assert.deepEqual(settings.env, { GROKBOT_DISPATCHER_HOME: "/Users/me/.grokbot-dispatcher", GROKBOT_DISPATCHER_THREAD: "claude" });
    assert.deepEqual(Object.keys(settings.hooks).sort(), ["PermissionRequest", "SessionEnd", "Stop", "StopFailure", "UserPromptSubmit"]);
    for (const [event, kind] of Object.entries(HOOKS)) {
      assert.ok(HOOK_EVENTS.includes(kind));
      const [hook] = settings.hooks[event][0].hooks;
      assert.equal(hook.type, "command");
      assert.equal(hook.command, "/usr/local/bin/node");
      // A turn StopFailure ends (an API error) is a failed one.
      const outcome = event === "StopFailure" ? ["--outcome", "failed"] : [];
      assert.deepEqual(hook.args, ["/Users/me/gd/bin/grokbot-dispatcher.mjs", "hook", "--backend", "claude", "--event", kind, ...outcome]);
    }
    // Every Claude Code hook that reports one of those events in the recorded session is installed.
    const fired = new Set(JSON.parse(fixture("hook-inputs.json")).map((h) => h.hook));
    for (const event of ["UserPromptSubmit", "PermissionRequest", "Stop", "SessionEnd"]) assert.ok(fired.has(event) && settings.hooks[event]);
  });
});

describe("launch", () => {
  it("starts a background session in the worktree, named after the bot and task, in a safe mode, and records it", async () => {
    await inHome({}, async ({ worktree }) => {
      const { calls, deps } = fakeCli();
      const out = await launchSession(BOT, spec(worktree, { modelSelection: { model: "haiku", effort: "low" } }), deps);
      assert.equal(calls.length, 1);
      const { args, cwd } = calls[0];
      assert.equal(cwd, worktree);
      const flag = (name) => args[args.indexOf(name) + 1];
      assert.equal(args[0], "--bg");
      assert.equal(flag("--name"), "CoreBot-fix-tests");
      assert.equal(flag("--model"), "haiku");
      assert.equal(flag("--effort"), "low");
      assert.equal(flag("--permission-mode"), "acceptEdits");
      assert.ok(JSON.parse(flag("--settings")).hooks.Stop);
      assert.deepEqual(args.slice(-2), ["--", "Fix the failing test"]);
      assert.equal(args.some((a) => /dangerously|bypass|--session-id|--remote-control/.test(a)), false);
      assert.equal(out.threadId, THREAD);
      assert.deepEqual(out.session, { sessionId: CLAUDE_SESSION_UUID, id: SHORT, name: "CoreBot-fix-tests", open: `claude attach ${SHORT}`, list: "claude agents" });
      const rec = findSession(THREAD);
      assert.deepEqual([rec.bot, rec.backend, rec.sessionId, rec.worktree, rec.branch, rec.open, rec.state], [BOT, "claude", CLAUDE_SESSION_UUID, worktree, "fix/tests", `claude attach ${SHORT}`, "busy"]);
      // The launch prompt is the bot's: its digest is in the sent log, so its hook event is never stepping in.
      assert.ok(readSentLog(BOT).threads[THREAD].messages.includes(promptDigest("Fix the failing test")));
      assert.equal(out.messageId, promptDigest("Fix the failing test"));
    });
  });

  it("full access asks nothing; no --runtime keeps auto (accept edits); approval-required asks for everything; Remote Control only when asked", async () => {
    await inHome({}, async ({ worktree }) => {
      const strict = fakeCli();
      await launchSession(BOT, spec(worktree, { runtimeMode: "approval-required", remoteControl: true }), strict.deps);
      const args = strict.calls[0].args;
      assert.equal(args[args.indexOf("--permission-mode") + 1], "default");
      assert.ok(args.indexOf("--remote-control") < args.indexOf("--"));
      const full = fakeCli();
      await launchSession(BOT, spec(worktree, { runtimeMode: "full-access" }), full.deps);
      const fullArgs = full.calls[0].args;
      assert.equal(fullArgs[fullArgs.indexOf("--permission-mode") + 1], "bypassPermissions");
      assert.equal(fullArgs.some((a) => /dangerously/.test(a)), false, "the documented permission mode, not the skip flag");
      const plain = fakeCli();
      await launchSession(BOT, spec(worktree, { runtimeMode: null }), plain.deps);
      const plainArgs = plain.calls[0].args;
      assert.equal(plainArgs[plainArgs.indexOf("--permission-mode") + 1], "acceptEdits");
      await assert.rejects(launchSession(BOT, spec(worktree, { runtimeMode: "yolo" }), fakeCli().deps), /has no runtime mode "yolo"/);
      await assert.rejects(launchSession(BOT, spec(worktree, { attachments: [{ name: "a.png" }] }), fakeCli().deps), (e) => e.code === "unsupported-capability");
    });
  });

  it("the Remote Control opt-in setting is the default when the launch doesn't say --remote-control itself", async () => {
    await inHome({}, async ({ home, worktree }) => {
      // Off by default (no settings.json): no --remote-control.
      const off = fakeCli();
      await launchSession(BOT, spec(worktree), off.deps);
      assert.equal(off.calls[0].args.includes("--remote-control"), false);

      // The setting on: a launch that says nothing about it picks that up.
      writeFileSync(path.join(home, ".grokbot-dispatcher", "settings.json"), JSON.stringify({ claude: { remoteControl: true } }));
      const on = fakeCli();
      const out = await launchSession(BOT, spec(worktree, { modelSelection: { model: "haiku" } }), on.deps);
      assert.ok(on.calls[0].args.indexOf("--remote-control") < on.calls[0].args.indexOf("--"));
      assert.equal(out.session.remoteControl, true);
    });
  });

  it("settling a session launched with Remote Control queues its turn-off for the watcher; unsettling drops it", async () => {
    await inHome({}, async ({ worktree }) => {
      // A fake CLI throughout: no real Remote Control session is ever registered.
      const on = fakeCli();
      await launchSession(BOT, spec(worktree, { remoteControl: true }), on.deps);
      assert.equal(findSession(THREAD).claude.remoteControl, true);
      const settled = await claudeBackend.organize.settle({}, THREAD);
      assert.equal(settled.settled, true);
      assert.equal(settled.remoteControl.state, "pending");
      assert.match(settled.remoteControl.note, /the watcher turns it off once the session is idle/);
      assert.equal(findSession(THREAD).claude.remoteControlOff.state, "pending");
      // The bot's command runs nothing in the session: the watcher does it.
      assert.deepEqual(on.calls.map((c) => c.args[0]), ["--bg"]);
      assert.deepEqual(await claudeBackend.organize.unsettle({}, THREAD), { settled: false });
      assert.equal(findSession(THREAD).claude.remoteControlOff, undefined, "reactivated: nothing pending");
      assert.equal(findSession(THREAD).claude.remoteControl, true, "kept: a later settle queues it again");
    });
    await inHome({}, async ({ worktree }) => {
      const off = fakeCli();
      await launchSession(BOT, spec(worktree), off.deps);
      assert.equal(findSession(THREAD).claude.remoteControl, false);
      const settled = await claudeBackend.organize.settle({}, THREAD);
      assert.deepEqual([settled.remoteControl.state, settled.remoteControl.reason], ["off", "not-on"]);
    });
  });

  it("fails with what to run once when Claude Code was never allowed to work in the repository", async () => {
    await inHome({}, async ({ worktree }) => {
      await assert.rejects(launchSession(BOT, spec(worktree), fakeCli({ untrusted: true }).deps), (e) => {
        assert.equal(e.code, "workspace-not-trusted");
        assert.match(e.hint, /Run `claude` once in .* "Yes, I trust this folder"; trust covers the repository and all its worktrees/);
        return true;
      });
      assert.equal(findSession(THREAD), null);
    });
  });

  it("a local launch runs in the folder --project names, and refuses a branch switch", async () => {
    await inHome({}, async ({ worktree }) => {
      const { calls, deps } = fakeCli();
      await launchSession(BOT, spec(worktree, { workspace: { type: "local" }, project: worktree }), deps);
      assert.equal(calls[0].cwd, worktree);
      await assert.rejects(launchSession(BOT, spec(worktree, { workspace: { type: "local", branch: "x" }, project: worktree }), fakeCli().deps), /takes no --branch/);
      await assert.rejects(launchSession(BOT, spec(worktree, { workspace: { type: "local" } }), fakeCli().deps), /--local --project <folder>/);
    });
  });
});

describe("a follow-up", () => {
  it("wakes a stopped session under its own id with no other flag, in its worktree", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "stopped" });
      recordSentMessage(BOT, THREAD, promptDigest("Continue"));
      const { calls, deps } = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", state: "stopped", pid: null } });
      const ids = [];
      const out = await sendPrompt(BOT, THREAD, "Continue", { beforeDispatch: (id) => ids.push(id) }, deps);
      assert.deepEqual(calls, [{ args: ["--resume", CLAUDE_SESSION_UUID, "--bg", "--", "Continue"], cwd: worktree }]);
      // The second "Continue" the bot sends here: numbered, as the session will number it.
      assert.deepEqual(ids, [`${promptDigest("Continue")}#2`]);
      assert.deepEqual(out, { messageId: ids[0], resumed: true });
      // Where it landed: started, as this process saw; a prompt it didn't see go in is unknown (a --key retry looks).
      assert.deepEqual(promptLanding(ids[0]), { landed: "started" });
      assert.deepEqual(promptLanding(`${promptDigest("Continue")}#3`), { landed: "unknown" });
    });
  });

  it("stops a live, idle session first (the documented way), then wakes it", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "idle" });
      const { calls, deps } = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", state: "done", status: "idle", pid: 4242 } });
      const out = await sendPrompt(BOT, THREAD, "Next step", {}, deps);
      assert.deepEqual(calls.map((c) => c.args.slice(0, 2)), [["stop", SHORT], ["--resume", CLAUDE_SESSION_UUID]]);
      assert.equal(out.restarted, true);
    });
  });

  it("is refused while a turn runs or the session waits on the user, and nothing reaches the session", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree);
      for (const agent of [
        { status: "busy", state: "working" },
        { status: "waiting", state: "blocked", waitingFor: "permission prompt" },
      ]) {
        const { calls, deps } = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", pid: 4242, ...agent } });
        const ids = [];
        await assert.rejects(sendPrompt(BOT, THREAD, "More", { beforeDispatch: (id) => ids.push(id) }, deps), (e) => e.code === "session-busy");
        assert.deepEqual([calls, ids], [[], []]);
      }
    });
  });

  it("stops and removes a copy the CLI started instead, says nothing was sent, and takes the prompt's id back", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "stopped" });
      const cli = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", state: "stopped", pid: null }, copy: true });
      // As `send` does: the id goes into the sent log before anything is run.
      const record = { beforeDispatch: (id) => recordSentMessage(BOT, THREAD, id) };
      await assert.rejects(sendPrompt(BOT, THREAD, "Next", record, cli.deps), /started a copy \(c0a70001\)/);
      assert.deepEqual(cli.calls.slice(1).map((c) => c.args), [["stop", "c0a70001"], ["rm", "c0a70001"]]);
      assert.ok(CLAUDE_COPY_UUID.startsWith("c0a70001"));
      assert.deepEqual(readSentLog(BOT).threads[THREAD].messages, []);
      // The retry is the session's first "Next", so a "Next" the user types later is the second: not the bot's.
      cli.state.copy = false;
      assert.equal((await sendPrompt(BOT, THREAD, "Next", record, cli.deps)).messageId, promptDigest("Next"));
    });
  });

  it("two sends of the same text go one after the other, so the one that got in keeps the session's number", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "stopped" });
      const cli = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", state: "stopped", pid: null }, copy: true });
      const record = { beforeDispatch: (id) => recordSentMessage(BOT, THREAD, id) };
      // The first one's resume wakes a copy (it fails); the second one's goes in.
      const run = cli.deps.run;
      let resumes = 0;
      cli.deps.run = async (args, opts) => {
        if (args[0] === "--resume" && ++resumes === 2) cli.state.copy = false;
        if (args[0] === "--resume" && resumes === 1) await new Promise((r) => setTimeout(r, 30));
        return run(args, opts);
      };
      const [a, b] = await Promise.allSettled([sendPrompt(BOT, THREAD, "Go", record, cli.deps), sendPrompt(BOT, THREAD, "Go", record, cli.deps)]);
      assert.equal(a.status, "rejected");
      assert.equal(b.value.messageId, promptDigest("Go"), "the session's first \"Go\"");
      assert.deepEqual(readSentLog(BOT).threads[THREAD].messages, [promptDigest("Go")]);
    });
  });

  it("keeps the prompt's id when the CLI was ended by a signal (the prompt may be in), and takes it back when it can't start", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "stopped" });
      const cli = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", state: "stopped", pid: null } });
      const record = { beforeDispatch: (id) => recordSentMessage(BOT, THREAD, id) };
      cli.deps.run = async () => ({ code: null, stdout: "", stderr: "", timedOut: false });
      await assert.rejects(sendPrompt(BOT, THREAD, "Signal", record, cli.deps));
      assert.deepEqual(readSentLog(BOT).threads[THREAD].messages, [promptDigest("Signal")]);
      cli.deps.run = async () => {
        throw Object.assign(new Error("spawn failed"), { code: "not-installed" });
      };
      await assert.rejects(sendPrompt(BOT, THREAD, "Spawn", record, cli.deps), /spawn failed/);
      assert.deepEqual(readSentLog(BOT).threads[THREAD].messages, [promptDigest("Signal")]);
    });
  });

  it("a send that waited for another one sends nothing if the user took the session meanwhile", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "stopped" });
      const cli = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", state: "stopped", pid: null } });
      const run = cli.deps.run;
      cli.deps.run = async (args, opts) => {
        // While the first send is in, the user takes the session over.
        if (args[0] === "--resume") updateTakeover(THREAD, () => ({ bot: BOT, state: "taken-over", at: T0 }));
        return run(args, opts);
      };
      const [first, second] = await Promise.allSettled([sendPrompt(BOT, THREAD, "One", {}, cli.deps), sendPrompt(BOT, THREAD, "Two", {}, cli.deps)]);
      assert.equal(first.status, "fulfilled");
      assert.equal(second.reason?.code, "session-taken-over");
      assert.deepEqual(cli.calls.filter((c) => c.args[0] === "--resume").map((c) => c.args.at(-1)), ["One"]);
    });
  });

  it("sends nothing into a session whose folder is gone", async () => {
    await inHome({}, async ({ home }) => {
      recorded(path.join(home, "work", "gone"), { state: "stopped" });
      const cli = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", state: "stopped", pid: null } });
      const ids = [];
      await assert.rejects(sendPrompt(BOT, THREAD, "Next", { beforeDispatch: (id) => ids.push(id) }, cli.deps), /is gone/);
      assert.deepEqual([cli.calls, ids], [[], []]);
    });
  });

  it("takes the prompt's id back when the CLI refuses the resume", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "stopped" });
      const cli = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", state: "stopped", pid: null } });
      const run = cli.deps.run;
      cli.deps.run = async (args, opts) => (args[0] === "--resume" ? { code: 1, stdout: "", stderr: "Error: session busy elsewhere", timedOut: false } : run(args, opts));
      await assert.rejects(sendPrompt(BOT, THREAD, "Next", { beforeDispatch: (id) => recordSentMessage(BOT, THREAD, id) }, cli.deps), /failed \(exit 1\)/);
      assert.deepEqual(readSentLog(BOT).threads[THREAD].messages, []);
    });
  });
});

describe("stop, wait and read", () => {
  it("stop is claude stop on the short id; a stopped session is left as it is", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "idle" });
      const live = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 4242 } });
      assert.deepEqual(await stopSession(THREAD, {}, live.deps), { stopped: true, sessionId: CLAUDE_SESSION_UUID });
      assert.deepEqual(live.calls.map((c) => c.args), [["stop", SHORT]]);
      const gone = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", state: "stopped", pid: null } });
      assert.equal((await stopSession(THREAD, { interrupt: true }, gone.deps)).stopped, false);
      assert.deepEqual(gone.calls, []);
    });
  });

  it("stop archives the session (done for the watcher) and reports its end; interrupt doesn't; the next send takes it off", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "idle" });
      const interrupted = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "busy", pid: 4242 } });
      await stopSession(THREAD, { interrupt: true }, interrupted.deps);
      assert.equal(findSession(THREAD).archivedAt, undefined, "an interrupt leaves it as it is");
      assert.deepEqual(claimHookEvents("claude").events, []);

      const live = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 4242 } });
      await stopSession(THREAD, {}, live.deps);
      const rec = findSession(THREAD);
      assert.ok(rec.archivedAt);
      assert.equal(sessionShellThread(rec).settledAt, rec.archivedAt, "settled, for the watcher");
      assert.deepEqual(claimHookEvents("claude").events.map((e) => e.event), ["session-ended"]);

      await sendPrompt(BOT, THREAD, "Continue", {}, live.deps);
      assert.equal(findSession(THREAD).archivedAt, undefined, "in use again");
    });
  });

  it("a send into a settled session unsettles it, as on T3 and Codex, so the watcher tracks it again", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "idle" });
      markSession(THREAD, "settledAt", true);
      assert.ok(findSession(THREAD).settledAt);
      const live = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 4242 } });
      await sendPrompt(BOT, THREAD, "One more thing", {}, live.deps);
      assert.equal(findSession(THREAD).settledAt, undefined);
      assert.equal(sessionShellThread(findSession(THREAD)).settledAt ?? null, null, "not settled, for the watcher");
    });
  });

  it("--wait returns once the turn is over, with its last message, or the approval it waits on", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "idle" });
      const idle = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 4242 } });
      const turn = await waitForTurn(THREAD, { timeoutSec: 5 }, idle.deps);
      assert.deepEqual([turn.state, turn.running, turn.lastAssistantMessage, turn.pendingApproval], ["idle", false, "BRANCH-B", null]);
      const waiting = fakeCli({ agent: { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "waiting", state: "blocked", waitingFor: "permission prompt", pid: 4242 } });
      assert.equal((await waitForTurn(THREAD, { timeoutSec: 5 }, waiting.deps)).pendingApproval.type, "approval");
    });
  });

  it("read shows the newest branch's messages since the last read, who wrote each, and what waits on the user", async () => {
    await inHome({}, ({ worktree }) => {
      const rec = recorded(worktree, { state: "waiting-approval" });
      for (const text of ["Reply with exactly: PONG-1", "Reply with exactly: PONG-2"]) recordSentMessage(BOT, THREAD, promptDigest(text));
      const agent = { id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "waiting", state: "blocked", waitingFor: "permission prompt", pid: 4242 };
      const first = buildSessionReadView(rec, agent, { sent: sentByThread(THREAD) });
      const users = first.view.items.filter((i) => i.role === "user").map((i) => [i.text.replace("Reply with exactly: ", ""), i.from]);
      assert.deepEqual(users.slice(0, 2), [["PONG-1", BOT], ["PONG-2", BOT]]);
      assert.deepEqual(users.find(([t]) => t === "TYPED-BY-USER"), ["TYPED-BY-USER", "user"]);
      assert.equal(first.view.state, "waiting");
      assert.equal(first.view.waiting[0].type, "approval");
      assert.equal(first.view.waiting[0].answerIn, `claude attach ${SHORT}`);
      assert.equal(first.view.session.open, `claude attach ${SHORT}`);
      const again = buildSessionReadView(rec, agent, { cursor: first.cursor, sent: sentByThread(THREAD) });
      assert.deepEqual([again.view.mode, again.view.count], ["new", 0]);
      const last = buildSessionReadView(rec, agent, { last: 1 });
      assert.deepEqual(last.view.items, [{ role: "assistant", at: last.view.items[0].at, text: "BRANCH-B" }]);
    });
  });

  it("read --role: the agent's messages only, --last counting just them, and the position still moves to the end", async () => {
    await inHome({}, ({ worktree }) => {
      const rec = recorded(worktree, { state: "idle" });
      const all = buildSessionReadView(rec, null, { all: true }).view;
      const assistants = all.items.filter((i) => i.role === "assistant");
      const users = all.items.filter((i) => i.role === "user");
      assert.ok(assistants.length >= 1 && users.length >= 2, "the transcript has both sides");
      const mine = buildSessionReadView(rec, null, { all: true, role: "assistant" });
      assert.deepEqual(mine.view.items.map((i) => i.text), assistants.map((i) => i.text));
      assert.deepEqual([mine.view.role, mine.view.hiddenByRole], ["assistant", users.length]);
      assert.deepEqual(buildSessionReadView(rec, null, { last: 1, role: "assistant" }).view.items.map((i) => i.text), [assistants.at(-1).text]);
      assert.deepEqual(buildSessionReadView(rec, null, { last: 1, role: "user" }).view.items.map((i) => i.text), [users.at(-1).text]);
      assert.equal(mine.cursor.itemId, buildSessionReadView(rec, null, { all: true }).cursor.itemId);
    });
  });

  it("read knows the bot's prompt by its text as sent, also when a secret in it is redacted for the view", async () => {
    await inHome({}, ({ worktree }) => {
      const rec = recorded(worktree, { state: "idle" });
      const file = transcriptPath({ sessionId: CLAUDE_SESSION_UUID, cwd: worktree });
      const lines = readFileSync(file, "utf8").trim().split("\n");
      const leaf = JSON.parse(lines.filter((l) => l.includes('"text":"BRANCH-B"'))[0]);
      const prompt = `Deploy with api_key=sk-${"q".repeat(40)} now`;
      const user = { ...JSON.parse(lines.find((l) => l.includes('"type":"user"'))), uuid: "uuid-9100", parentUuid: leaf.uuid, message: { role: "user", content: prompt } };
      writeFileSync(file, `${lines.join("\n")}\n${JSON.stringify(user)}\n`);
      recordSentMessage(BOT, THREAD, promptDigest(prompt));
      const { view } = buildSessionReadView(rec, null, { last: 1, sent: sentByThread(THREAD) });
      assert.equal(view.items[0].from, BOT);
      assert.doesNotMatch(view.items[0].text, /sk-q{20}/);
    });
  });

  it("read numbers a prompt as the session does, also when its earlier ones are not in the transcript read", async () => {
    await inHome({}, ({ worktree }) => {
      // The bot sent "Reply with exactly: PONG-1" twice: once before what the transcript holds (cut off by the tail
      // read, or rewound away), then again; the session counted both.
      const digest = promptDigest("Reply with exactly: PONG-1");
      updateSessions((sessions, nowIso) => {
        sessions[THREAD] = { threadId: THREAD, bot: BOT, backend: "claude", sessionId: CLAUDE_SESSION_UUID, worktree, state: "idle", stateAt: nowIso };
      });
      const prompt = { id: "p1", event: "prompt-submitted", at: T0, promptId: digest };
      let rec = findSession(THREAD);
      rec = applyHookEvent(applyHookEvent(rec, prompt), { ...prompt, id: "p2" });
      recordSentMessage(BOT, THREAD, digest);
      // Only the first is the bot's in this test: the one the transcript shows is the session's second.
      const { view } = buildSessionReadView(rec, null, { all: true, sent: sentByThread(THREAD) });
      assert.equal(view.items.find((i) => i.text === "Reply with exactly: PONG-1").from, "user");
      recordSentMessage(BOT, THREAD, `${digest}#2`);
      const again = buildSessionReadView(rec, null, { all: true, sent: sentByThread(THREAD) });
      assert.equal(again.view.items.find((i) => i.text === "Reply with exactly: PONG-1").from, BOT);
    });
  });

  it("read falls back to the last message the hooks reported when the transcript can't be read", async () => {
    await inHome({ transcript: false }, ({ worktree }) => {
      const rec = { ...recorded(worktree, { state: "idle" }), activity: { runStatus: "completed", messages: [{ runId: `${THREAD}:turn:1`, text: "All green.", at: T0 }] } };
      const { view } = buildSessionReadView(rec, null, {});
      assert.equal(view.fallback, true);
      assert.deepEqual(view.items.map((i) => i.text), ["All green."]);
      assert.equal(view.state, "completed");
    });
  });
});

describe("what claude agents shows that the hooks didn't", () => {
  const rec = (extra) => ({ threadId: THREAD, bot: BOT, backend: "claude", sessionId: CLAUDE_SESSION_UUID, state: "busy", stateAt: T0, worktree: null, ...extra });
  const later = Date.parse(T0) + 60_000;

  it("ends a turn the user interrupted (no Stop hook) and a session whose process went away", () => {
    const running = rec({ activity: { turn: 2, runStatus: "running", runStartedAt: T0 } });
    assert.deepEqual(reconcileEvents([{ id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 1 }], { now: later, sessions: [running] }), [{ sessionId: CLAUDE_SESSION_UUID, event: "turn-ended" }]);
    assert.deepEqual(reconcileEvents([], { now: later, sessions: [running] }), [{ sessionId: CLAUDE_SESSION_UUID, event: "session-ended" }]);
    // A launch whose first prompt never got reported counts as one turn that ended.
    assert.equal(reconcileEvents([{ sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 1 }], { now: later, sessions: [rec({})] })[0].event, "turn-ended");
  });

  it("clears an approval the user answered in the session (no hook says so) once its process works again", () => {
    const asking = rec({ state: "waiting-approval", activity: { turn: 1, runStatus: "running", approval: { id: `${THREAD}:approval:1`, kind: "command", createdAt: T0 } } });
    const agent = (fields) => [{ sessionId: CLAUDE_SESSION_UUID, kind: "background", pid: 1, ...fields }];
    assert.deepEqual(reconcileEvents(agent({ status: "busy" }), { now: later, sessions: [asking] }), [{ sessionId: CLAUDE_SESSION_UUID, event: "approval-resolved" }]);
    assert.deepEqual(reconcileEvents(agent({ status: "waiting", waitingFor: "permission" }), { now: later, sessions: [asking] }), [], "still asking");
    // Applied, the session is working on with nothing pending.
    const next = applyHookEvent(asking, { id: "e1", event: "approval-resolved", at: new Date(later).toISOString() });
    assert.equal(next.state, "busy");
    assert.equal(next.activity.approval, null);
  });

  it("leaves alone what agrees, what is already stopped, and what changed in the last 20 seconds", () => {
    const busyAgent = [{ sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "busy", pid: 1 }];
    assert.deepEqual(reconcileEvents(busyAgent, { now: later, sessions: [rec({ activity: { turn: 1, runStatus: "running" } })] }), []);
    assert.deepEqual(reconcileEvents([], { now: later, sessions: [rec({ state: "stopped" })] }), []);
    assert.deepEqual(reconcileEvents([], { now: Date.parse(T0) + 5_000, sessions: [rec({})] }), []);
    const idleDone = rec({ state: "idle", activity: { turn: 3, runStatus: "completed" } });
    assert.deepEqual(reconcileEvents([{ sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 1 }], { now: later, sessions: [idleDone] }), []);
  });
});

describe("the watcher's claude agents check (no status files to read)", () => {
  it("writes nothing when a hook fired while claude agents was being asked", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree);
      updateSessions((sessions) => {
        sessions[THREAD].activity = { turn: 1, runStatus: "running", runStartedAt: T0 };
      });
      const timers = [];
      const fakeTimers = { setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout: () => {} };
      // While the (slow) listing runs, the turn's Stop hook lands; the listing then says the process is idle.
      const listAgents = async () => {
        writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: "Done." });
        return [{ id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 4242 }];
      };
      const logs = [];
      const stream = createClaudeStream({ onValues: () => {}, log: (event) => logs.push(event), timers: fakeTimers, now: () => Date.now() + 60_000, listAgents });
      stream.start();
      await timers.find((t) => t.ms === STATUS_POLL_MS).fn();
      stream.stop();
      assert.deepEqual(claimHookEvents("claude").events.map((e) => [e.event, e.message ?? null]), [["turn-ended", "Done."]], "only the hook's own event");
      assert.equal(logs.includes("session-reconciled"), false);
    });
  });

  it("writes nothing when a hook was applied while claude agents was being asked (an older listing)", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree);
      updateSessions((sessions) => {
        sessions[THREAD].activity = { turn: 1, runStatus: "running", runStartedAt: T0 };
      });
      const timers = [];
      const fakeTimers = { setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout: () => {} };
      // The listing was taken while idle; meanwhile the turn ended and the bot's next prompt started a new one, and
      // the stream already applied both (the inbox is empty again when the listing returns).
      const listAgents = async () => {
        updateSessions((sessions, nowIso) => {
          sessions[THREAD].activity = { ...sessions[THREAD].activity, turn: 2, runStatus: "running", runStartedAt: nowIso };
        });
        return [{ id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 4242 }];
      };
      const stream = createClaudeStream({ onValues: () => {}, timers: fakeTimers, now: () => Date.now() + 60_000, listAgents });
      stream.start();
      await timers.find((t) => t.ms === STATUS_POLL_MS).fn();
      stream.stop();
      assert.deepEqual(claimHookEvents("claude").events, []);
    });
  });

  it("ends the turn when the listing still shows the process idle and nothing else came", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree);
      updateSessions((sessions) => {
        sessions[THREAD].activity = { turn: 1, runStatus: "running", runStartedAt: "2030-01-01T00:00:00.000Z" };
      });
      const timers = [];
      const fakeTimers = { setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout: () => {} };
      const listAgents = async () => [{ id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 4242 }];
      const stream = createClaudeStream({ onValues: () => {}, timers: fakeTimers, now: () => Date.now() + 60_000, listAgents });
      stream.start();
      await timers.find((t) => t.ms === STATUS_POLL_MS).fn();
      stream.stop();
      // No reply of this turn's own in the transcript (all of it is older than the turn): none is made up.
      assert.deepEqual(claimHookEvents("claude").events.map((e) => [e.event, e.message ?? null]), [["turn-ended", null]]);
    });
  });
});

describe("ids, models and worktrees", () => {
  it("a thread id is claude-<session id>; a short id is the start of the session id", async () => {
    await inHome({}, ({ worktree }) => {
      assert.equal(ownsThreadId(THREAD), true);
      assert.equal(ownsThreadId(`claude-${SHORT}`), false);
      assert.equal(ownsThreadId("thread:project:a:b"), false);
      recorded(worktree);
      recordSession({ bot: "KitBot", backend: "claude", threadId: threadIdFor(OTHER_CLAUDE_SESSION_UUID), sessionId: OTHER_CLAUDE_SESSION_UUID });
      assert.equal(resolveThreadId(SHORT, { bot: BOT }), THREAD);
      assert.equal(resolveThreadId(`claude-${SHORT.toUpperCase()}`, { bot: BOT }), THREAD);
      // "5e55" starts both: the bot's own session first.
      assert.equal(resolveThreadId("5e55", { bot: BOT }), THREAD);
      assert.throws(() => resolveThreadId("5e55", { bot: "GuideBot" }), (e) => e.code === "thread-id-ambiguous");
      assert.throws(() => resolveThreadId("abc", { bot: BOT }), (e) => e.code === "no-thread-match");
    });
  });

  it("models are Claude Code's aliases or ids; the model of a running session isn't changed from outside", async () => {
    assert.deepEqual(validateModel({ model: "haiku", effort: "high" }).modelSelection, { instanceId: "claude", model: "haiku", effort: "high" });
    assert.throws(() => validateModel({ model: "haiku", instanceId: "codex" }), /--instance must be left out/);
    assert.throws(() => validateModel({ model: "a b" }), /not a Claude Code model/);
    assert.throws(() => validateModel({ model: "haiku", effort: "ultra" }), /--effort/);
    await assert.rejects(claudeBackend.models.set({}, {}), (e) => e.code === "unsupported-capability");
    assert.equal(sessionName("CoreBot · Fix: the  flaky test!"), "CoreBot-fix-the-flaky-test");
  });

  it("a session that isn't settled holds its worktree; settling it frees it", async () => {
    await inHome({}, async ({ worktree }) => {
      recorded(worktree, { state: "idle" });
      let busy = await resolveBusyWorktrees(BOT);
      assert.equal(busy.heldPaths.size, 1);
      assert.equal(busy.threadsChecked, true);
      const settled = await claudeBackend.organize.settle({}, THREAD);
      assert.equal(settled.settled, true);
      // Not launched with Remote Control, and no transcript says it was on: nothing to turn off.
      assert.deepEqual([settled.remoteControl.state, settled.remoteControl.reason], ["off", "not-on"]);
      busy = await resolveBusyWorktrees(BOT);
      assert.equal(busy.heldPaths.size, 0);
      assert.equal((await claudeBackend.threads.get({}, THREAD)).settled, true);
      assert.deepEqual(await claudeBackend.organize.unsettle({}, THREAD), { settled: false });
    });
  });
});
