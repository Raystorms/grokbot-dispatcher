// Claude Code's status files (lib/backend/claude/status-file.js) against what the real CLI wrote (the fixtures in
// test/fixtures/claude-2.1.314/, see its README), and the watcher's reconcile look (lib/backend/claude/reconcile.js)
// reading them from a temp home's ~/.claude/sessions: the files answer, and `claude agents` (faked) is asked only
// for what they can't.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLAUDE_SESSION_UUID, OTHER_CLAUDE_SESSION_UUID } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { agentActivity, waitsOnPermission } from "../lib/backend/claude/agents.js";
import { createClaudeStream, GONE_HOLD_MS, QUIET_MS, RECONCILE_IDLE_MS, RECONCILE_MS, STATUS_HOLD_MS, STATUS_POLL_MS } from "../lib/backend/claude/reconcile.js";
import { readStatusFiles, statusFileDir } from "../lib/backend/claude/status-file.js";
import { threadIdFor } from "../lib/backend/claude/sessions.js";
import { claimHookEvents, writeHookEvent } from "../lib/sessions/hook-events.js";
import { recordSession, updateSessions } from "../lib/state/session-registry.js";

const FIX = fileURLToPath(new URL("./fixtures/claude-2.1.314/sessions/", import.meta.url));
const SHORT = CLAUDE_SESSION_UUID.slice(0, 8);
const THREAD = threadIdFor(CLAUDE_SESSION_UUID);
const T = Date.parse("2030-01-01T00:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
/** How many times `claude agents` is asked in `span` ms at most every `every` ms, on looks STATUS_POLL_MS apart. */
const timesIn = (span, every) => Math.ceil(span / (Math.ceil(every / STATUS_POLL_MS) * STATUS_POLL_MS));

/** The recorded status files in a temp folder, with this test's session ids. */
function fixtureDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "gd-claude-status-"));
  cpSync(FIX, dir, { recursive: true });
  return dir;
}

describe("Claude Code's status files", () => {
  it("reads every running process's record as Claude Code wrote it, and never the key files beside them", () => {
    const list = readStatusFiles({ dir: fixtureDir(), isPidAlive: () => true });
    const byPid = Object.fromEntries(list.map((a) => [a.pid, a]));
    assert.deepEqual(Object.keys(byPid).map(Number), [4242, 4243, 4244, 4245]);
    assert.deepEqual(
      { id: byPid[4242].id, sessionId: byPid[4242].sessionId, kind: byPid[4242].kind, status: byPid[4242].status, statusAt: byPid[4242].statusAt },
      { id: "5e550001", sessionId: "session-0001", kind: "background", status: "busy", statusAt: 1793545652106 },
    );
    assert.equal(agentActivity(byPid[4242]), "busy");
    assert.equal(agentActivity(byPid[4243]), "waiting");
    assert.equal(waitsOnPermission(byPid[4243]), true);
    assert.equal(byPid[4243].waitingFor, "permission prompt");
    // A terminal session is no background one (and has no short id); a process just started has no status yet.
    assert.deepEqual([byPid[4244].kind, byPid[4244].id], ["interactive", null]);
    assert.equal(byPid[4245].status, null);
  });

  it("leaves out a record whose process is gone (a killed process leaves its file behind)", () => {
    const list = readStatusFiles({ dir: fixtureDir(), isPidAlive: (pid) => pid !== 4242 });
    assert.equal(list.some((a) => a.pid === 4242), false);
    assert.equal(list.length, 3);
  });

  it("can't answer without the folder, or with a file it can't read", () => {
    assert.equal(readStatusFiles({ dir: path.join(tmpdir(), "gd-no-such-claude-dir", "sessions"), isPidAlive: () => true }), null);
    const torn = fixtureDir();
    writeFileSync(path.join(torn, "4246.json"), '{"pid":4246,"sessionId":"sess');
    assert.equal(readStatusFiles({ dir: torn, isPidAlive: () => true }), null);
    const wrongPid = fixtureDir();
    writeFileSync(path.join(wrongPid, "4247.json"), JSON.stringify({ pid: 1, sessionId: "session-0009", kind: "bg", status: "idle" }));
    assert.equal(readStatusFiles({ dir: wrongPid, isPidAlive: () => true }), null);
    // An empty folder answers: nothing runs.
    assert.deepEqual(readStatusFiles({ dir: mkdtempSync(path.join(tmpdir(), "gd-claude-status-")), isPidAlive: () => true }), []);
  });

  it("keeps the record started last when two live ones name the same session (a killed process's pid taken by another)", () => {
    const dir = fixtureDir();
    // 4242's process was killed mid-turn and its pid went to some other program; the session runs on as 4248.
    writeFileSync(path.join(dir, "4248.json"), JSON.stringify({ pid: 4248, sessionId: "session-0001", kind: "bg", jobId: "5e550001", startedAt: 1793545700000, status: "waiting", waitingFor: "permission prompt", statusUpdatedAt: 1793545701000 }));
    const mine = readStatusFiles({ dir, isPidAlive: () => true }).filter((a) => a.sessionId === "session-0001");
    assert.deepEqual(mine.map((a) => [a.pid, a.status]), [[4248, "waiting"]]);
  });

  it("never follows a link or waits on a pipe in place of a status file", { skip: process.platform === "win32" ? "POSIX links and pipes" : false }, () => {
    const linked = fixtureDir();
    const outside = path.join(mkdtempSync(path.join(tmpdir(), "gd-claude-status-")), "elsewhere.json");
    writeFileSync(outside, JSON.stringify({ pid: 4249, sessionId: "session-0009", kind: "bg", status: "idle" }));
    symlinkSync(outside, path.join(linked, "4249.json"));
    assert.equal(readStatusFiles({ dir: linked, isPidAlive: () => true }), null);
    const piped = fixtureDir();
    execFileSync("mkfifo", [path.join(piped, "4250.json")]);
    // Opened for reading with no writer, a pipe would block the watcher here.
    assert.equal(readStatusFiles({ dir: piped, isPidAlive: () => true }), null);
  });

  it("lives in Claude Code's config folder: CLAUDE_CONFIG_DIR, else ~/.claude", () => {
    assert.equal(statusFileDir({ CLAUDE_CONFIG_DIR: "/Users/me/.claude-work" }), path.resolve("/Users/me/.claude-work/sessions"));
  });
});

/**
 * A temp home with this test's session recorded (its state changed at `T`), and a reconcile stream on fake timers
 * whose clock the test moves; `claude agents` is faked by `agents` and counted.
 */
async function withStream(fn, { activity = { turn: 1, runStatus: "running", runStartedAt: iso(T) }, state = "busy", agents = () => [] } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-claude-status-home-"));
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  const saved = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    await withHome(home, async () => {
      recordSession({ bot: "CoreBot", backend: "claude", threadId: THREAD, sessionId: CLAUDE_SESSION_UUID, name: "CoreBot-fix-tests", worktree: null, open: `claude attach ${SHORT}`, startedAt: iso(T), state });
      updateSessions((sessions) => {
        sessions[THREAD].activity = activity;
        sessions[THREAD].stateAt = iso(T);
      });
      const sessionsDir = path.join(home, ".claude", "sessions");
      mkdirSync(sessionsDir, { recursive: true });
      /** This session's status file, as a live process's (this test's own pid); null deletes it. */
      const status = (fields, pid = process.pid) => {
        const file = path.join(sessionsDir, `${pid}.json`);
        if (fields === null) return rmSync(file, { force: true });
        writeFileSync(file, JSON.stringify({ pid, sessionId: CLAUDE_SESSION_UUID, kind: "bg", jobId: SHORT, version: "2.1.314", ...fields }));
      };
      const clock = { now: T };
      let asked = 0;
      const timers = [];
      const logs = [];
      const stream = createClaudeStream({
        onValues: () => {},
        log: (event) => logs.push(event),
        timers: { setTimeout: (f, ms) => timers.push({ f, ms }), clearTimeout: () => {} },
        now: () => clock.now,
        listAgents: async () => (asked++, agents()),
        rcOffMs: 999_999,
      });
      stream.start();
      /** Move the clock to `at` (ms after T) and run one look. */
      const lookAt = async (at) => {
        clock.now = T + at;
        const i = timers.findIndex((t) => t.ms === STATUS_POLL_MS);
        await timers.splice(i, 1)[0].f();
      };
      const events = () => claimHookEvents("claude").events.map((e) => e.event);
      try {
        await fn({ status, lookAt, events, asked: () => asked, home, logs });
      } finally {
        stream.stop();
      }
    });
  } finally {
    if (saved !== undefined) process.env.CLAUDE_CONFIG_DIR = saved;
  }
}

describe("the watcher's look at the status files", () => {
  it("ends a turn the hooks missed (an interrupt) within a few seconds of the process going idle, without claude agents", async () => {
    await withStream(async ({ status, lookAt, events, asked }) => {
      status({ status: "busy", statusUpdatedAt: T + 100 });
      await lookAt(2_000);
      // Idle at 5 s (no Stop hook: the user pressed Esc), well inside the quiet time after the turn started.
      status({ status: "idle", statusUpdatedAt: T + 5_000 });
      await lookAt(5_000 + STATUS_HOLD_MS - 1);
      assert.deepEqual(events(), [], "a Stop hook may still be on its way");
      await lookAt(5_000 + STATUS_HOLD_MS);
      assert.ok(5_000 + STATUS_HOLD_MS < QUIET_MS);
      assert.deepEqual(events(), ["turn-ended"]);
      assert.equal(asked(), 0);
    });
  });

  it("leaves a status from before the session's last change to the quiet time", async () => {
    // The process went idle before the registry's last change (a turn that ended before its launch was recorded).
    await withStream(async ({ status, lookAt, events }) => {
      status({ status: "idle", statusUpdatedAt: T - 1_000 });
      await lookAt(STATUS_HOLD_MS + 1_000);
      assert.deepEqual(events(), []);
      await lookAt(QUIET_MS);
      assert.deepEqual(events(), ["turn-ended"]);
    });
  });

  it("writes nothing while a hook's event waits in the inbox", async () => {
    await withStream(async ({ status, lookAt, events }) => {
      status({ status: "idle", statusUpdatedAt: T + 1_000 });
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: "Done." });
      await lookAt(30_000);
      assert.deepEqual(events(), ["turn-ended"], "only the hook's own");
    });
  });

  it("clears an approval the user answered in the session once its process works again", async () => {
    const activity = { turn: 1, runStatus: "running", runStartedAt: iso(T), approval: { id: `${THREAD}:approval:1`, kind: "command", createdAt: iso(T) } };
    await withStream(
      async ({ status, lookAt, events }) => {
        status({ status: "waiting", waitingFor: "permission prompt", statusUpdatedAt: T + 50 });
        await lookAt(4_000);
        assert.deepEqual(events(), []);
        status({ status: "busy", statusUpdatedAt: T + 6_000 });
        await lookAt(6_000 + STATUS_HOLD_MS);
        assert.deepEqual(events(), ["approval-resolved"]);
      },
      { activity, state: "waiting-approval" },
    );
  });

  it("ends a session whose record went away, once it stayed away (a follow-up's restart doesn't)", async () => {
    await withStream(
      async ({ status, lookAt, events, asked }) => {
        status({ status: "idle", statusUpdatedAt: T + 100 });
        await lookAt(QUIET_MS);
        // A follow-up stops the process and wakes it again: the record is gone for a moment, then a new one comes.
        status(null);
        await lookAt(QUIET_MS + 2_000);
        status({ status: "busy", statusUpdatedAt: T + QUIET_MS + 3_000 });
        await lookAt(QUIET_MS + GONE_HOLD_MS + 4_000);
        assert.deepEqual(events(), []);
        // Then it ends for good (put away by Claude Code's supervisor, no SessionEnd hook).
        status(null);
        await lookAt(QUIET_MS + GONE_HOLD_MS + 6_000);
        assert.deepEqual(events(), []);
        await lookAt(QUIET_MS + 2 * GONE_HOLD_MS + 6_000);
        assert.deepEqual(events(), ["session-ended"]);
        assert.equal(asked(), 0);
      },
      { activity: { turn: 1, runStatus: "completed" }, state: "idle" },
    );
  });

  it("asks claude agents for a session the files can't answer (a record with no status, as an older Claude Code writes), every RECONCILE_MS", async () => {
    await withStream(
      async ({ status, lookAt, events, asked }) => {
        status({ statusUpdatedAt: undefined });
        for (let at = QUIET_MS; at < QUIET_MS + 60_000; at += STATUS_POLL_MS) await lookAt(at);
        assert.equal(asked(), timesIn(60_000, RECONCILE_MS));
        assert.deepEqual(events(), []);
      },
      { agents: () => [{ id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "busy", pid: process.pid }] },
    );
  });

  it("asks claude agents for a session it saw whose new process writes no status (after GONE_HOLD_MS, not at once)", async () => {
    await withStream(
      async ({ status, lookAt, events, asked }) => {
        status({ status: "busy", statusUpdatedAt: T + 100 });
        await lookAt(QUIET_MS);
        // Restarted (a new pid) under a Claude Code that writes no status.
        status(null);
        status({ startedAt: T + QUIET_MS + 500 }, process.ppid);
        await lookAt(QUIET_MS + 2_000);
        assert.equal(asked(), 0, "a new process's first moment");
        await lookAt(QUIET_MS + 2_000 + GONE_HOLD_MS);
        assert.equal(asked(), 1);
        assert.deepEqual(events(), ["turn-ended"]);
      },
      { agents: () => [{ id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: process.ppid }] },
    );
  });

  it("doesn't count a record's time without a status toward its being gone (a restart after that ends nothing)", async () => {
    await withStream(
      async ({ status, lookAt, events, asked }) => {
        status({ status: "busy", statusUpdatedAt: T + 100 });
        await lookAt(QUIET_MS);
        status({ startedAt: T + 1 });
        await lookAt(QUIET_MS + 2_000);
        await lookAt(QUIET_MS + 2_000 + GONE_HOLD_MS);
        assert.equal(asked(), 1, "no status for GONE_HOLD_MS: claude agents says it is busy");
        // Its process restarts: no file for a moment.
        status(null);
        await lookAt(QUIET_MS + 4_000 + GONE_HOLD_MS);
        assert.deepEqual(events(), []);
      },
      { agents: () => [{ id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "busy", pid: process.pid }] },
    );
  });

  it("still acts on what the files say of one session when claude agents fails for another", async () => {
    await withStream(
      async ({ status, lookAt, events, asked, logs }) => {
        // A second session the files say nothing of (claude agents is asked for it, and fails every time).
        recordSession({ bot: "CoreBot", backend: "claude", threadId: threadIdFor(OTHER_CLAUDE_SESSION_UUID), sessionId: OTHER_CLAUDE_SESSION_UUID, startedAt: iso(T) });
        status({ status: "idle", statusUpdatedAt: T + 1_000 });
        await lookAt(QUIET_MS + 5_000);
        assert.equal(asked(), 1);
        assert.deepEqual(events(), ["turn-ended"]);
        assert.ok(logs.includes("session-reconcile-failed"));
      },
      {
        agents: () => {
          throw new Error("claude agents --json timed out");
        },
      },
    );
  });

  it("asks claude agents when there is no status folder at all, every RECONCILE_MS while a turn runs and every RECONCILE_IDLE_MS otherwise", async () => {
    const count = async (activity, state) => {
      let n = 0;
      await withStream(
        async ({ lookAt, asked, home }) => {
          rmSync(path.join(home, ".claude", "sessions"), { recursive: true });
          for (let at = QUIET_MS; at < QUIET_MS + 10 * 60_000; at += STATUS_POLL_MS) await lookAt(at);
          n = asked();
        },
        { activity, state, agents: () => [{ id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: state === "busy" ? "busy" : "idle", pid: process.pid }] },
      );
      return n;
    };
    assert.equal(await count({ turn: 1, runStatus: "running", runStartedAt: iso(T) }, "busy"), timesIn(10 * 60_000, RECONCILE_MS));
    assert.equal(await count({ turn: 1, runStatus: "completed" }, "idle"), timesIn(10 * 60_000, RECONCILE_IDLE_MS));
  });

  it("ends a session whose file a killed process left behind (claude agents confirms it, the file never having shown it alive)", async () => {
    await withStream(
      async ({ status, lookAt, events, asked }) => {
        // A pid no process has: the file stays, the process is gone.
        status({ status: "busy", statusUpdatedAt: T + 100 }, 999_999_999);
        await lookAt(QUIET_MS);
        assert.equal(asked(), 1);
        assert.deepEqual(events(), ["session-ended"]);
      },
      { agents: () => [{ id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", state: "failed" }] },
    );
  });

  it("goes by each session's own record (another session's says nothing about it)", async () => {
    await withStream(async ({ status, lookAt, events }) => {
      status({ sessionId: OTHER_CLAUDE_SESSION_UUID, jobId: "5e550002", status: "idle", statusUpdatedAt: T + 1_000 }, process.ppid);
      status({ status: "busy", statusUpdatedAt: T + 100 });
      await lookAt(QUIET_MS + 5_000);
      assert.deepEqual(events(), []);
    });
  });
});
