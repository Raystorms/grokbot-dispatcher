// Turning a settled Claude Code session's Remote Control off: the terminal screen the attach reads
// (lib/backend/claude/term-screen.js), the attach-and-disconnect driver against a scripted stand-in for `claude attach`
// that draws what Claude Code 2.1.314 drew (lib/backend/claude/remote-control.js), the watcher's pass and the
// settle marks (lib/backend/claude/rc-settle.js), the store's one-time migration and the setup page's label. No real
// Claude Code session is attached to and no Remote Control session is registered here.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createScreen } from "../lib/backend/claude/term-screen.js";
import { disconnectRemoteControl, panelOptions } from "../lib/backend/claude/remote-control.js";
import {
  clearRemoteControlOff,
  processRemoteControlOff,
  queueRemoteControlOff,
  remoteControlInTranscript,
  remoteControlOutcome,
  RC_OFF_ATTEMPTS,
  RC_OFF_RETRY_MS,
} from "../lib/backend/claude/rc-settle.js";
import { createClaudeStream } from "../lib/backend/claude/reconcile.js";
import { threadIdFor } from "../lib/backend/claude/sessions.js";
import { withFileLockAsync } from "../lib/json-store.js";
import { migrateBackupDir, sessionRegistryPath, sessionSendLockFile } from "../lib/paths.js";
import { findSession, markSession, recordSession, updateSessions } from "../lib/state/session-registry.js";
import { storeSummary, upsertThread } from "../lib/state/thread-store.js";
import { CLAUDE_SETTLED_RC_OFF_MIGRATION, queueSettledClaudeRemoteControlOff } from "../lib/state/thread-store-migrate.js";
import { remoteControlSub } from "../lib/setup-ui/page-client.js";
import { withHome } from "./cli-env.js";
import { CLAUDE_SESSION_UUID, OTHER_CLAUDE_SESSION_UUID } from "./fixtures.js";

const BOT = "CoreBot";
const THREAD = threadIdFor(CLAUDE_SESSION_UUID);
const SHORT = CLAUDE_SESSION_UUID.slice(0, 8);
const KEY = Object.freeze({ up: "\x1b[A", esc: "\x1b", enter: "\r", detach: "\x1a", backspace: "\x7f" });
const FAST = Object.freeze({ attach: 1_500, connecting: 300, suggestion: 600, panel: 600, select: 300, confirm: 800, detach: 500 });

const newHome = () => {
  const home = mkdtempSync(path.join(tmpdir(), "gd-rc-off-"));
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  return home;
};
// Transcripts are looked for under the decoy home's .claude, never the developer's own config folder.
delete process.env.CLAUDE_CONFIG_DIR;

/**
 * The real processes two tests start (each `sleep` named by a duration no one else uses), which ignore SIGTERM and
 * hangup on purpose. Each test ends whatever of them is left, by pid and with SIGKILL, in a `finally` (so a failing
 * test leaves nothing either); the file's last hook does it once more and fails the run if it had to.
 */
const STAND_IN_MARKERS = ["sleep 30.913", "sleep 31.37"];
/** The pids whose whole command is one of `commands` exactly (never a process that only mentions it, a shell say). */
function standInPids(commands = STAND_IN_MARKERS) {
  const listed = spawnSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" }).stdout ?? "";
  return listed
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(.*?)\s*$/.exec(l))
    .filter((m) => m && commands.includes(m[2]))
    .map((m) => Number(m[1]))
    .filter((pid) => pid > 1 && pid !== process.pid);
}
function killStandIns(commands = STAND_IN_MARKERS) {
  const pids = standInPids(commands);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone meanwhile */
    }
  }
  return pids;
}
after(() => {
  if (process.platform === "win32") return;
  const left = killStandIns();
  assert.deepEqual(left, [], "a stand-in process outlived its test (killed now)");
});

describe("the terminal screen the attach reads", () => {
  it("places text by cursor moves, erases, and keeps a sequence cut between two writes", () => {
    const s = createScreen({ cols: 40, rows: 6 });
    s.write("\x1b[2J\x1b[H\x1b[38;2;1;2;3mhello\x1b[39m\x1b[3;5Hworld\x1b[1Bx\x1b[11Gy");
    assert.deepEqual(s.lines().slice(0, 4), ["hello", "", "    world", "         xy"]);
    s.write("\x1b[3;1H\x1b[");
    s.write("K");
    assert.equal(s.lines()[2], "", "the cut sequence was applied whole");
    s.write("\x1b]0;title\x07\x1b[?1049h");
    assert.ok(s.lines().every((l) => l === ""), "the alternate screen starts empty");
    s.write("\x1b[6;1Hlast\r\nnext");
    assert.deepEqual(s.lines().slice(-2), ["last", "next"], "a line feed on the bottom row scrolls");
  });

  it("finds the panel's options and which is selected: the panel at the bottom, never the same words higher up (Codex review)", () => {
    const lines = ["", "   Remote Control", "", "   This session is available …", "", "   ❯ Disconnect this session", "     Show QR code   Scan…", "     Continue", "", "   Enter to select · Esc to continue"];
    assert.deepEqual(panelOptions(lines).map((o) => [o.label, o.selected]), [["Disconnect this session", true], ["Show QR code", false], ["Continue", false]]);
    assert.equal(panelOptions(["❯ /remote-control"]), null);
    // The conversation quotes the panel (Disconnect selected); the real one at the bottom has Continue selected.
    const quoted = ["   Remote Control", "   ❯ Disconnect this session", "     Continue", "   Enter to select · Esc to continue", "", "", "", "", "   Remote Control", "     Disconnect this session", "     Show QR code", "   ❯ Continue", "", "   Enter to select · Esc to continue"];
    assert.deepEqual(panelOptions(quoted).find((o) => o.selected).label, "Continue");
    // Only quoted, nothing at the bottom: no panel.
    assert.equal(panelOptions([...quoted.slice(0, 4), "", "", "", "", "", "", "❯"]), null);
  });
});

/**
 * A stand-in for `claude attach <id>` under a pseudo-terminal: it draws, the way Claude Code 2.1.314 did, the session
 * at its prompt, the command's suggestion as it is typed, the /remote-control panel and its answer, and reacts to the
 * keys the driver sends. `writes` is every key sent, in order.
 */
function fakeAttach({ rcOn = true, busy = false, panel = true, moves = true, disconnects = true, suggestion, exitAtOnce = false, ignoreDetach = false, draft = "", quoted = false, closeOnUp = false } = {}) {
  const writes = [];
  const signals = [];
  const st = { typed: draft, open: false, sel: 2, rcOn, said: "" };
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let exited = false;
  const exit = () => {
    if (exited) return;
    exited = true;
    setImmediate(() => child.emit("exit", 0));
  };
  const draw = () => {
    if (exited) return;
    const rows = new Map();
    rows.set(1, " ▐▛███▛█   Claude Code v2.1.314");
    rows.set(3, ` ▝▝   ▝▝   ~/work${st.rcOn ? " · /rc active" : ""}`);
    rows.set(6, "❯ Reply with just the word ok.");
    rows.set(8, "⏺ ok");
    // The conversation quoting an empty prompt, the command and its suggestion (as past turns can show them).
    if (quoted) ["❯", "❯ /remote-control", "  ❯ /remote-control                         Disconnect Remote Control"].forEach((q, i) => rows.set(20 + i, q));
    if (st.said) rows.set(13, `  ⎿  ${st.said}`);
    if (busy) rows.set(44, "✻ Working… (3s · esc to interrupt)");
    if (st.open) {
      rows.set(41, "   Remote Control");
      rows.set(43, "   This session is available in the Claude mobile app and at https://claude.ai/code/session_TEST.");
      ["Disconnect this session", "Show QR code   Scan with your phone to open this session", "Continue"].forEach((o, i) => rows.set(45 + i, `   ${st.sel === i ? "❯" : " "} ${o}`));
      rows.set(49, "   Enter to select · Esc to continue");
    } else {
      if (st.typed === "/remote-control") rows.set(45, `  ❯ /remote-control                         ${suggestion ?? (st.rcOn ? "Disconnect Remote Control" : "Control this session from your phone or claude.ai/code")}`);
      rows.set(46, "────────────────────────────────── gd-test ─");
      // As Claude Code draws it: a no-break space after the ❯.
      rows.set(47, st.typed ? `❯\u00a0${st.typed}` : "❯\u00a0");
      rows.set(48, "──────────────────────────────────────────────");
      rows.set(49, "  ⏸ manual mode on · ← for agents");
    }
    child.stdout.write("\x1b[2J\x1b[H" + [...rows].map(([r, text]) => `\x1b[${r};1H${text}`).join(""));
  };
  child.stdin = {
    write(keys) {
      writes.push(keys);
      if (keys === KEY.detach) return ignoreDetach ? undefined : exit();
      if (keys === "/remote-control") st.typed += keys;
      else if (/^\x7f+$/.test(keys)) st.typed = st.typed.slice(0, Math.max(0, st.typed.length - keys.length));
      else if (keys === KEY.up && st.open && closeOnUp) st.open = false;
      else if (keys === KEY.up && st.open && moves) st.sel = Math.max(0, st.sel - 1);
      else if (keys === KEY.esc) st.open = false;
      else if (keys === KEY.enter && st.open) {
        st.open = false;
        if (st.sel === 0 && disconnects) {
          st.rcOn = false;
          st.said = "Remote Control disconnected.";
        }
      } else if (keys === KEY.enter && st.typed === "/remote-control") {
        st.typed = "";
        if (panel) st.open = true;
      }
      setImmediate(draw);
    },
    end() {},
    on() {},
  };
  child.kill = (signal) => {
    signals.push(signal);
    if (!ignoreDetach || signal === "SIGKILL") exit();
  };
  setImmediate(() => (exitAtOnce ? exit() : draw()));
  return { spawnAttach: () => child, writes, signals };
}

const run = (fake) => disconnectRemoteControl(SHORT, { spawnAttach: fake.spawnAttach, timeouts: FAST });

describe("turning Remote Control off by attaching to the session", () => {
  it("opens /remote-control, selects Disconnect, checks the session answered, and detaches: those keys and no other", async () => {
    const fake = fakeAttach();
    const out = await run(fake);
    assert.deepEqual(out, { state: "off", reason: "disconnected", wasOn: true, url: "https://claude.ai/code/session_TEST" });
    assert.deepEqual(fake.writes, ["/remote-control", KEY.enter, KEY.up, KEY.up, KEY.enter, KEY.detach]);
  });

  it("already off (Claude Code offers to connect it): the typed command is taken back and nothing else is pressed", async () => {
    const fake = fakeAttach({ rcOn: false });
    assert.deepEqual(await run(fake), { state: "off", reason: "not-connected", wasOn: false });
    assert.deepEqual(fake.writes, ["/remote-control", KEY.backspace.repeat(15), KEY.detach]);
  });

  it("a suggestion it doesn't know: the command taken back, no Enter, and it fails safe", async () => {
    const fake = fakeAttach({ suggestion: "Something a later version says" });
    assert.deepEqual(await run(fake), { state: "failed", reason: "unexpected-suggestion" });
    assert.deepEqual(fake.writes, ["/remote-control", KEY.backspace.repeat(15), KEY.detach]);
  });

  it("a draft in the prompt: nothing is typed, even with the conversation quoting an empty prompt and the command (Codex review)", async () => {
    const fake = fakeAttach({ draft: "half a thought", quoted: true });
    assert.deepEqual(await run(fake), { state: "failed", reason: "no-empty-prompt" });
    assert.deepEqual(fake.writes, [KEY.detach]);
  });

  it("a turn running: nothing is typed, the session is left for later", async () => {
    const fake = fakeAttach({ busy: true });
    assert.deepEqual(await run(fake), { state: "busy", reason: "turn-running" });
    assert.deepEqual(fake.writes, [KEY.detach]);
  });

  it("no panel after Enter: no further key but the detach", async () => {
    const fake = fakeAttach({ panel: false });
    assert.deepEqual(await run(fake), { state: "failed", reason: "panel-not-shown" });
    assert.deepEqual(fake.writes, ["/remote-control", KEY.enter, KEY.detach]);
  });

  it("a selection that doesn't move to Disconnect: Esc closes the panel unchanged", async () => {
    const fake = fakeAttach({ moves: false });
    assert.deepEqual(await run(fake), { state: "failed", reason: "disconnect-not-selected" });
    assert.equal(fake.writes.filter((k) => k === KEY.enter).length, 1, "Disconnect was never chosen");
    assert.deepEqual(fake.writes.slice(-2), [KEY.esc, KEY.detach]);
  });

  it("a panel that went away (closed elsewhere, a turn started) gets no Esc, which could stop that turn (Codex review)", async () => {
    const fake = fakeAttach({ closeOnUp: true });
    assert.deepEqual(await run(fake), { state: "failed", reason: "selection-not-shown" });
    assert.equal(fake.writes.includes(KEY.esc), false);
    assert.deepEqual(fake.writes, ["/remote-control", KEY.enter, KEY.up, KEY.detach]);
  });

  it("chosen, but the session doesn't say it disconnected: failed, not taken for done", async () => {
    const fake = fakeAttach({ disconnects: false });
    const out = await run(fake);
    assert.equal(out.state, "failed");
    assert.equal(out.reason, "not-confirmed");
  });

  it("an attach that doesn't detach is ended, SIGTERM then SIGKILL, and waited for (Codex review)", async () => {
    const fake = fakeAttach({ ignoreDetach: true });
    const out = await run(fake);
    assert.equal(out.state, "off");
    assert.equal(out.detached, false);
    assert.deepEqual(fake.signals, ["SIGTERM", "SIGKILL"]);
  });

  it("a real attach process group with a member that ignores SIGTERM is ended whole, after its leader has gone (Codex review)", { skip: process.platform === "win32" }, async () => {
    // The leader (`exec cat`) ends on EOF; its background child ignores SIGTERM and outlives it.
    let child;
    const spawnAttach = () =>
      (child = spawn("/bin/sh", ["-c", 'trap "" TERM; (trap "" TERM; sleep 30.913) & exec cat >/dev/null'], { stdio: ["pipe", "pipe", "pipe"], detached: true }));
    try {
      const out = await disconnectRemoteControl(SHORT, { spawnAttach, timeouts: { ...FAST, attach: 300, detach: 400 } });
      assert.equal(out.reason, "no-empty-prompt");
      assert.throws(() => process.kill(-child.pid, 0), (e) => e.code === "ESRCH", "nothing of the group is left");
    } finally {
      // Whatever the outcome, nothing of it is left (by pid, SIGKILL: it ignores SIGTERM).
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* gone */
      }
      killStandIns(["sleep 30.913"]);
    }
  });

  it("the process `script` starts in a group of its own, ignoring hangup and SIGTERM, is ended too (Codex review)", { skip: !["darwin", "linux"].includes(process.platform) }, async () => {
    // A unique duration names it for the check afterwards.
    const marker = "31.37";
    const inner = `trap "" HUP TERM; exec sleep ${marker}`;
    const cmd = process.platform === "darwin" ? `cat | /usr/bin/script -q /dev/null /bin/sh -c '${inner}'` : `cat | script -q -e -c '${inner}' /dev/null`;
    let child;
    const spawnAttach = () => (child = spawn("/bin/sh", ["-c", cmd], { stdio: ["pipe", "pipe", "pipe"], detached: true }));
    try {
      const out = await disconnectRemoteControl(SHORT, { spawnAttach, timeouts: { ...FAST, attach: 800, detach: 600 } });
      assert.equal(out.reason, "no-empty-prompt");
      assert.deepEqual(standInPids([`sleep ${marker}`]), [], "nothing of the attach is left");
    } finally {
      // Whatever the outcome: the wrapper's group, and the stand-in in `script`'s own session, by pid with SIGKILL.
      try {
        if (child?.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* gone */
      }
      killStandIns([`sleep ${marker}`]);
    }
  });

  it("an attach that ends at once, or no pseudo-terminal to attach with, fails with why", async () => {
    assert.equal((await run(fakeAttach({ exitAtOnce: true }))).reason, "attach-ended");
    assert.deepEqual(await disconnectRemoteControl(SHORT, { spawnAttach: () => null }), { state: "failed", reason: "unsupported-platform" });
  });
});

describe("the watcher's pass and the settle marks", () => {
  const record = (extra = {}, claude = {}) => {
    recordSession({ bot: BOT, backend: "claude", threadId: THREAD, sessionId: CLAUDE_SESSION_UUID, state: "idle", open: `claude attach ${SHORT}` });
    updateSessions((s) => {
      Object.assign(s[THREAD], extra);
      s[THREAD].claude = claude;
    });
  };
  const agent = (o = {}) => [{ id: SHORT, sessionId: CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 4242, ...o }];
  const spy = (result) => {
    const calls = [];
    return { calls, disconnect: async (id) => (calls.push(id), result) };
  };
  const off = () => findSession(THREAD).claude?.remoteControlOff;

  it("settling queues a session launched with Remote Control, records one without it as not on, and unsettling drops it", async () => {
    await withHome(newHome(), async () => {
      record({}, { remoteControl: true });
      markSession(THREAD, "settledAt", true);
      assert.equal(queueRemoteControlOff(THREAD).state, "pending");
      assert.equal(queueRemoteControlOff(THREAD, { platform: "win32" }).state, "failed", "no pseudo-terminal on Windows");
      clearRemoteControlOff(THREAD);
      assert.equal(off(), undefined);
      updateSessions((s) => {
        s[THREAD].claude = { remoteControl: false };
      });
      assert.deepEqual([queueRemoteControlOff(THREAD).state, off().reason], ["off", "not-on"]);
      assert.match(remoteControlOutcome({ state: "failed", reason: "panel-not-shown" }).note, /Archive it there/);
    });
  });

  it("an idle settled session: attached to, turned off, recorded; a busy or registry-busy one is left pending", async () => {
    await withHome(newHome(), async () => {
      record({ settledAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      const busy = spy({ state: "off", reason: "disconnected" });
      assert.equal(await processRemoteControlOff({ listAgents: async () => agent({ status: "busy" }), disconnect: busy.disconnect }), null);
      assert.deepEqual(busy.calls, [], "a turn running: not attached to");
      updateSessions((s) => {
        s[THREAD].state = "busy";
      });
      assert.equal(await processRemoteControlOff({ listAgents: async () => agent(), disconnect: busy.disconnect }), null);
      assert.deepEqual(busy.calls, [], "the registry says a turn may run");
      updateSessions((s) => {
        s[THREAD].state = "idle";
      });
      const ok = spy({ state: "off", reason: "disconnected", url: "https://claude.ai/code/session_TEST" });
      const runs = [];
      const out = await processRemoteControlOff({ listAgents: async () => agent(), disconnect: ok.disconnect, run: async (args) => (runs.push(args), { code: 0 }) });
      assert.deepEqual(out, { threadId: THREAD, state: "off", reason: "disconnected" });
      assert.deepEqual(ok.calls, [SHORT]);
      assert.deepEqual(runs, [], "a running session isn't stopped");
      assert.deepEqual([off().state, off().url], ["off", "https://claude.ai/code/session_TEST"]);
      assert.equal(await processRemoteControlOff({ listAgents: async () => agent(), disconnect: ok.disconnect }), null, "done once");
    });
  });

  it("a stopped session is stopped again after the attach started it; a failure is tried again later, then stays failed", async () => {
    await withHome(newHome(), async () => {
      record({ settledAt: "2030-01-01T00:00:00.000Z", state: "stopped" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      const runs = [];
      const bad = spy({ state: "failed", reason: "panel-not-shown" });
      let clock = Date.parse("2030-01-02T00:00:00.000Z");
      // Stopped when asked first; running (idle) once the attach has started it again.
      let listing;
      const deps = {
        listAgents: async () => listing,
        disconnect: async (id) => ((listing = agent()), bad.disconnect(id)),
        run: async (args) => (runs.push(args), (listing = agent({ pid: null, status: null, state: "stopped" })), { code: 0 }),
        now: () => clock,
      };
      listing = agent({ pid: null, status: null, state: "stopped" });
      for (let i = 1; i < RC_OFF_ATTEMPTS; i++) {
        assert.equal((await processRemoteControlOff(deps)).state, "pending");
        assert.equal(off().attempts, i);
        assert.equal(await processRemoteControlOff(deps), null, "not before its retry time");
        clock += RC_OFF_RETRY_MS * i;
      }
      assert.deepEqual(await processRemoteControlOff(deps), { threadId: THREAD, state: "failed", reason: "panel-not-shown" });
      assert.equal(bad.calls.length, RC_OFF_ATTEMPTS);
      assert.deepEqual(runs, Array.from({ length: RC_OFF_ATTEMPTS }, () => ["stop", SHORT]), "stopped again each time");
    });
  });

  it("a stopped session isn't stopped again when a turn runs in it now (Codex review)", async () => {
    await withHome(newHome(), async () => {
      record({ settledAt: "2030-01-01T00:00:00.000Z", state: "stopped" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      const runs = [];
      const stoppedAgent = agent({ pid: null, status: null, state: "stopped" });
      // The driver saw a turn running (started from claude.ai while the attach reconnected): nothing stopped.
      let listing = stoppedAgent;
      const busy = spy({ state: "busy", reason: "turn-running" });
      await processRemoteControlOff({ listAgents: async () => listing, disconnect: async (id) => ((listing = agent({ status: "busy" })), busy.disconnect(id)), run: async (args) => (runs.push(args), { code: 0 }) });
      assert.deepEqual(runs, []);
      assert.equal(off().state, "pending");
      // Turned off, but a turn started right after: not stopped either.
      listing = stoppedAgent;
      const ok = spy({ state: "off", reason: "disconnected" });
      await processRemoteControlOff({ listAgents: async () => listing, disconnect: async (id) => ((listing = agent({ status: "busy" })), ok.disconnect(id)), run: async (args) => (runs.push(args), { code: 0 }) });
      assert.deepEqual(runs, []);
      assert.equal(off().state, "off");
    });
  });

  it("a disconnect the screen confirmed but the transcript doesn't is not taken for done (an old answer on screen)", async () => {
    await withHome(newHome(), async () => {
      record({ settledAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      const said = { value: "on" };
      const deps = { listAgents: async () => agent(), disconnect: async () => ({ state: "off", reason: "disconnected", wasOn: true }), inTranscript: () => said.value, confirmTries: 2, confirmPollMs: 1 };
      assert.deepEqual(await processRemoteControlOff(deps), { threadId: THREAD, state: "pending", reason: "not-confirmed-transcript" });
      // Claude Code recorded it: done.
      said.value = "off";
      updateSessions((s) => {
        delete s[THREAD].claude.remoteControlOff.nextAt;
      });
      assert.deepEqual(await processRemoteControlOff(deps), { threadId: THREAD, state: "off", reason: "disconnected" });
    });
  });

  it("a stopped session reactivated while the attach ran isn't stopped again (Codex review)", async () => {
    await withHome(newHome(), async () => {
      record({ settledAt: "2030-01-01T00:00:00.000Z", state: "stopped" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      const runs = [];
      let listing = agent({ pid: null, status: null, state: "stopped" });
      const disconnect = async () => {
        listing = agent();
        updateSessions((s) => {
          delete s[THREAD].settledAt;
          delete s[THREAD].claude.remoteControlOff;
        });
        return { state: "failed", reason: "panel-not-shown" };
      };
      await processRemoteControlOff({ listAgents: async () => listing, disconnect, run: async (args) => (runs.push(args), { code: 0 }) });
      assert.deepEqual(runs, []);
    });
  });

  it("reactivated while Claude Code is asked again before the re-stop: left running (Codex review)", async () => {
    await withHome(newHome(), async () => {
      record({ settledAt: "2030-01-01T00:00:00.000Z", state: "stopped" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      const runs = [];
      let calls = 0;
      const listAgents = async () => {
        calls++;
        if (calls === 1) return agent({ pid: null, status: null, state: "stopped" });
        updateSessions((s) => {
          delete s[THREAD].settledAt;
          delete s[THREAD].claude.remoteControlOff;
        });
        return agent();
      };
      await processRemoteControlOff({ listAgents, disconnect: async () => ({ state: "off", reason: "disconnected" }), run: async (args) => (runs.push(args), { code: 0 }) });
      assert.equal(calls, 2);
      assert.deepEqual(runs, []);
    });
  });

  it("one left waiting (a turn, an approval nobody answers) doesn't hold up the ones behind it (Codex review)", async () => {
    await withHome(newHome(), async () => {
      const other = threadIdFor(OTHER_CLAUDE_SESSION_UUID);
      record({ settledAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      recordSession({ bot: BOT, backend: "claude", threadId: other, sessionId: OTHER_CLAUDE_SESSION_UUID, state: "idle" });
      updateSessions((s) => {
        s[other].settledAt = "2030-01-01T00:00:00.000Z";
        s[other].claude = { remoteControl: true, remoteControlOff: { state: "pending" } };
      });
      // Queued after the first one.
      updateSessions((s) => {
        s[other].claude.remoteControlOff.at = "2999-01-01T00:00:00.000Z";
      });
      let asked = 0;
      const listAgents = async () => (asked++, [...agent({ status: "waiting", waitingFor: "permission" }), { id: "5e550002", sessionId: OTHER_CLAUDE_SESSION_UUID, kind: "background", status: "idle", pid: 4343 }]);
      const ok = spy({ state: "off", reason: "disconnected" });
      const out = await processRemoteControlOff({ listAgents, disconnect: ok.disconnect });
      assert.deepEqual(out, { threadId: other, state: "off", reason: "disconnected" });
      assert.deepEqual(ok.calls, ["5e550002"]);
      assert.equal(asked, 1, "Claude Code asked once for the pass");
      assert.equal(off().state, "pending", "the waiting one is still pending");
    });
  });

  it("a registry left busy by an end no hook reported: gone ahead with once Claude Code has said idle for a while (Codex review)", async () => {
    await withHome(newHome(), async () => {
      record({ settledAt: "2030-01-01T00:00:00.000Z", state: "busy", stateAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      const ok = spy({ state: "off", reason: "disconnected" });
      const at = (iso) => () => Date.parse(iso);
      assert.equal(await processRemoteControlOff({ listAgents: async () => agent(), disconnect: ok.disconnect, now: at("2030-01-01T00:01:00.000Z") }), null);
      assert.deepEqual(ok.calls, [], "not yet: a hook may be on its way");
      assert.equal((await processRemoteControlOff({ listAgents: async () => agent(), disconnect: ok.disconnect, now: at("2030-01-01T00:05:00.000Z") })).state, "off");
      assert.deepEqual(ok.calls, [SHORT]);
    });
  });

  it("reactivated while Claude Code is asked, or while the attach runs: not attached to, nothing written over it (Codex review)", async () => {
    await withHome(newHome(), async () => {
      const unsettle = () =>
        updateSessions((s) => {
          delete s[THREAD].settledAt;
          if (s[THREAD].claude) delete s[THREAD].claude.remoteControlOff;
        });
      record({ settledAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      const never = spy({ state: "off", reason: "disconnected" });
      assert.equal(await processRemoteControlOff({ listAgents: async () => (unsettle(), agent()), disconnect: never.disconnect }), null);
      assert.deepEqual(never.calls, []);
      record({ settledAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      assert.equal(await processRemoteControlOff({ listAgents: async () => agent(), disconnect: async () => (unsettle(), { state: "off", reason: "disconnected" }) }), null);
      assert.equal(off(), undefined, "the reactivation stands");
    });
  });

  it("not on, gone, reactivated or its lock held: each handled without attaching", async () => {
    await withHome(newHome(), async () => {
      const never = spy({ state: "off", reason: "disconnected" });
      // Not on (the migration queues every settled session): recorded off, no attach.
      record({ settledAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: false, remoteControlOff: { state: "pending", reason: "migration" } });
      assert.equal(await processRemoteControlOff({ listAgents: async () => agent(), disconnect: never.disconnect }), null);
      assert.deepEqual([off().state, off().reason], ["off", "not-on"]);
      // Gone from Claude Code.
      record({ settledAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      assert.equal((await processRemoteControlOff({ listAgents: async () => [], disconnect: never.disconnect })).reason, "session-gone");
      // Reactivated (not done any more): dropped.
      record({}, { remoteControl: true, remoteControlOff: { state: "pending" } });
      updateSessions((s) => {
        delete s[THREAD].settledAt;
      });
      await processRemoteControlOff({ listAgents: async () => agent(), disconnect: never.disconnect });
      assert.equal(off(), undefined);
      // A follow-up holding its lock: skipped this pass.
      record({ settledAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      let release;
      const held = withFileLockAsync(sessionSendLockFile(THREAD), () => new Promise((r) => (release = r)));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(await processRemoteControlOff({ listAgents: async () => agent(), disconnect: never.disconnect }), null);
      release();
      await held;
      assert.equal(off().state, "pending");
      assert.deepEqual(never.calls, []);
    });
  });

  it("the transcript's last word on Remote Control decides for a session not launched with it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-rc-transcript-"));
    const file = path.join(dir, "t.jsonl");
    const line = (o) => JSON.stringify(o);
    writeFileSync(file, [line({ type: "user", message: { content: "hi" } }), line({ type: "system", subtype: "bridge_status", content: "/remote-control is active" })].join("\n"));
    assert.equal(remoteControlInTranscript({}, { transcriptFile: file }), "on");
    writeFileSync(file, readFileSync(file, "utf8") + "\n" + line({ type: "bridge-session", bridgeSessionId: "" }));
    assert.equal(remoteControlInTranscript({}, { transcriptFile: file }), "off");
    writeFileSync(file, line({ type: "user", message: { content: "no bridge here" } }));
    assert.equal(remoteControlInTranscript({}, { transcriptFile: file }), null);
    assert.equal(remoteControlInTranscript({}, { transcriptFile: path.join(dir, "missing.jsonl") }), null);
  });

  it("one turned off whose session connected again (woken with its saved options) is turned off again", async () => {
    await withHome(newHome(), async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "gd-rc-rearm-"));
      const transcriptFile = path.join(dir, "t.jsonl");
      const line = (o) => JSON.stringify(o);
      writeFileSync(transcriptFile, [line({ type: "system", subtype: "bridge_status" }), line({ type: "bridge-session", bridgeSessionId: "" })].join("\n"));
      record({ settledAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: true, remoteControlOff: { state: "off", reason: "disconnected" } });
      const ok = spy({ state: "off", reason: "disconnected" });
      const deps = { transcriptFile, listAgents: async () => agent(), disconnect: ok.disconnect };
      assert.equal(await processRemoteControlOff(deps), null, "still off by its transcript");
      assert.equal(await processRemoteControlOff(deps), null, "unchanged: not read again");
      // Claude Code woke it (an update's restart, say): its Remote Control connected again.
      writeFileSync(transcriptFile, readFileSync(transcriptFile, "utf8") + "\n" + line({ type: "system", subtype: "bridge_status", content: "/remote-control is active" }));
      assert.deepEqual(await processRemoteControlOff(deps), { threadId: THREAD, state: "off", reason: "disconnected" });
      assert.deepEqual(ok.calls, [SHORT]);
    });
  });

  it("the claude lane's stream runs the pass on its own timer while one is pending", async () => {
    await withHome(newHome(), async () => {
      record({ settledAt: "2030-01-01T00:00:00.000Z" }, { remoteControl: true, remoteControlOff: { state: "pending" } });
      const timers = [];
      const calls = [];
      const stream = createClaudeStream({ onValues: () => {}, timers: { setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout: () => {} }, rcOffMs: 7, rcOff: async (deps) => calls.push(typeof deps.listAgents) });
      stream.start();
      await timers.find((t) => t.ms === 7).fn();
      stream.stop();
      assert.deepEqual(calls, ["function"]);
    });
  });
});

describe("the one-time turn-off for claude sessions settled before", () => {
  it("backs up the registry, queues only settled or archived claude sessions with no outcome yet, and runs once", async () => {
    await withHome(newHome(), async () => {
      upsertThread({ bot: BOT, threadId: "th_1", backend: "t3", createdAt: "2030-01-01T00:00:00.000Z" });
      const other = threadIdFor(OTHER_CLAUDE_SESSION_UUID);
      recordSession({ bot: BOT, backend: "claude", threadId: THREAD, sessionId: CLAUDE_SESSION_UUID, state: "idle" });
      recordSession({ bot: BOT, backend: "claude", threadId: other, sessionId: OTHER_CLAUDE_SESSION_UUID, state: "idle" });
      recordSession({ bot: BOT, backend: "codex", threadId: "codex-x", sessionId: "codex-x", state: "idle" });
      markSession(THREAD, "settledAt", true);
      markSession("codex-x", "settledAt", true);
      const before = readFileSync(sessionRegistryPath(), "utf8");
      const result = queueSettledClaudeRemoteControlOff();
      assert.equal(result.name, CLAUDE_SETTLED_RC_OFF_MIGRATION);
      assert.equal(result.queued, 1);
      assert.equal(readFileSync(path.join(result.backup, "cli-sessions.json"), "utf8"), before, "a byte-for-byte backup");
      assert.deepEqual(findSession(THREAD).claude.remoteControlOff.state, "pending");
      assert.equal(findSession(other).claude, undefined, "not settled: untouched");
      assert.equal(findSession("codex-x").claude, undefined, "another backend's: untouched");
      assert.deepEqual(storeSummary().migrations.find((m) => m.name === CLAUDE_SETTLED_RC_OFF_MIGRATION), result);
      markSession(other, "settledAt", true);
      assert.equal(queueSettledClaudeRemoteControlOff(), null, "once");
      assert.equal(findSession(other).claude, undefined);
      assert.equal(readdirSync(migrateBackupDir()).filter((f) => f.endsWith(CLAUDE_SETTLED_RC_OFF_MIGRATION)).length, 1);
    });
  });

  it("nothing settled: recorded with no backup", async () => {
    await withHome(newHome(), async () => {
      upsertThread({ bot: BOT, threadId: "th_1", backend: "t3", createdAt: "2030-01-01T00:00:00.000Z" });
      recordSession({ bot: BOT, backend: "claude", threadId: THREAD, sessionId: CLAUDE_SESSION_UUID, state: "idle" });
      const result = queueSettledClaudeRemoteControlOff();
      assert.deepEqual([result.queued, result.backup], [0, null]);
      assert.equal(existsSync(migrateBackupDir()), false);
    });
  });
});

describe("the setup page's Remote Control label", () => {
  it("says it is being turned off, off, or not turned off (why in the tooltip); nothing when it wasn't on", () => {
    assert.match(remoteControlSub({ remoteControl: { state: "pending" } }), /Remote Control: turning off/);
    assert.match(remoteControlSub({ remoteControl: { state: "off", reason: "disconnected" } }), />Remote Control off</);
    assert.match(remoteControlSub({ remoteControl: { state: "failed", reason: "panel-not-shown" } }), /title="panel-not-shown">Remote Control not turned off/);
    assert.equal(remoteControlSub({ remoteControl: { state: "off", reason: "not-on" } }), "");
    assert.equal(remoteControlSub({}), "");
    assert.doesNotMatch(remoteControlSub({ remoteControl: { state: "failed", reason: '"><script>' } }), /<script>/);
  });
});
