// What the claude and codex backends refuse with, and the helpers they share inside their own folders (their pids,
// run states and Codex timestamps): the CLI's JSON for a command a backend can't do, and the behaviour the helpers
// had as separate copies.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BOT_ID, CLAUDE_SESSION_UUID, codexUuid } from "./fixtures.js";
import { cliEnv, withHome } from "./cli-env.js";
import { claudeBackend } from "../lib/backend/claude/backend.js";
import { codexBackend } from "../lib/backend/codex/backend.js";
import { threadIdFor } from "../lib/backend/claude/sessions.js";
import { recordSession } from "../lib/state/session-registry.js";
import { refused, UnsupportedCapabilityError } from "../lib/backend/errors.js";
import { mayRun } from "../lib/backend/claude/helpers.js";
import { isoFromSec } from "../lib/backend/codex/helpers.js";
import { isPidAlive } from "../lib/process-util.js";

const CLI = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const CODEX_THREAD = `codex-${codexUuid(1)}`;

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
      resolve({ code: error ? error.code : 0, stdout });
    });
  });
}

/** A temp home holding one claude and one codex session. */
function homeWithSessions() {
  const home = mkdtempSync(path.join(tmpdir(), "gd-refuse-"));
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  withHome(home, () => {
    recordSession({ bot: BOT_ID, backend: "claude", threadId: threadIdFor(CLAUDE_SESSION_UUID), sessionId: CLAUDE_SESSION_UUID, state: "idle" });
    recordSession({ bot: BOT_ID, backend: "codex", threadId: CODEX_THREAD, sessionId: codexUuid(1), state: "idle" });
  });
  return home;
}

const REFUSALS = [
  { backend: "claude", thread: threadIdFor(CLAUDE_SESSION_UUID), command: "rename", error: "Claude Code has no command to rename a background session from outside: rename it in the session with /rename" },
  { backend: "claude", thread: threadIdFor(CLAUDE_SESSION_UUID), command: "fork", error: "Forking a Claude Code session isn't supported by grokbot-dispatcher yet: launch a new session instead" },
  { backend: "codex", thread: CODEX_THREAD, command: "rename", error: "A Codex thread is renamed in Codex itself (/rename in `codex resume`), not by grokbot-dispatcher" },
  { backend: "codex", thread: CODEX_THREAD, command: "fork", error: "Forking a Codex thread isn't supported by grokbot-dispatcher yet: launch a new thread instead" },
  { backend: "codex", thread: CODEX_THREAD, command: "archive", error: "On the codex backend `settle` archives the thread in the ChatGPT app: use `settle` (and `unsettle` to bring it back)" },
  { backend: "codex", thread: CODEX_THREAD, command: "unarchive", error: "On the codex backend `unsettle` unarchives the thread in the ChatGPT app: use `unsettle`" },
];

describe("a command a backend can't do", () => {
  it("prints the same failure JSON through the CLI: ok false, the reason, the code, exit 1", async () => {
    const home = homeWithSessions();
    try {
      for (const { backend, thread, command, error } of REFUSALS) {
        const env = cliEnv(home, { GROKBOT_DISPATCHER_BACKEND: backend });
        const out = await runCli([command, "--bot", BOT_ID, "--bot-name", "CoreBot", "--thread", thread, "--name", "x"], env);
        assert.equal(out.code, 1, `${backend} ${command}`);
        assert.equal(out.stdout, `${JSON.stringify({ ok: false, error, code: "unsupported-capability" })}
`, `${backend} ${command}`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("is an Error with the code and the reason as its message, from either backend", async () => {
    const cases = [
      [() => claudeBackend.models.set({}, {}), "A Claude Code session keeps the model it was launched with"],
      [() => claudeBackend.events.message(), "The low-usage pause doesn't run on Claude Code sessions"],
      [() => codexBackend.organize.rename(), "A Codex thread is renamed in Codex itself"],
    ];
    for (const [call, start] of cases) {
      await assert.rejects(call(), (e) => e instanceof Error && e.code === "unsupported-capability" && e.message.startsWith(start));
    }
  });

  it("is an UnsupportedCapabilityError whether the contract or a backend raises it", () => {
    const own = refused("Not here: use the other command");
    assert.ok(own instanceof UnsupportedCapabilityError);
    assert.equal(own.name, "UnsupportedCapabilityError");
    assert.equal(own.code, "unsupported-capability");
    assert.equal(own.message, "Not here: use the other command");
    const missing = new UnsupportedCapabilityError("partial", "limits", "autoResume");
    assert.equal(missing.message, 'The "partial" backend does not support limits (limits.autoResume was called)');
    assert.deepEqual([missing.backend, missing.capability, missing.method], ["partial", "limits", "autoResume"]);
  });
});

describe("the helpers a backend's files share", () => {
  it("claude: a turn may run while the session is busy, waits on an approval, or a turn it saw start hasn't ended", () => {
    assert.equal(mayRun({ state: "busy" }), true);
    assert.equal(mayRun({ state: "waiting-approval" }), true);
    assert.equal(mayRun({ state: "idle", activity: { runStatus: "running" } }), true);
    assert.equal(mayRun({ state: "idle" }), false);
    assert.equal(mayRun({ state: "idle", activity: { runStatus: "ended" } }), false);
    assert.equal(mayRun({ state: "stopped", activity: null }), false);
  });

  it("codex: Codex's seconds become an ISO time, and nothing usable becomes null", () => {
    assert.equal(isoFromSec(1), "1970-01-01T00:00:01.000Z");
    assert.equal(isoFromSec(1_700_000_000.5), "2023-11-14T22:13:20.500Z");
    for (const none of [0, -5, NaN, Infinity, undefined, null, "5", {}]) assert.equal(isoFromSec(none), null, String(none));
  });

  it("a process still counts as there when we may not signal it, and a pid that isn't a positive integer never does", () => {
    const killWith = (code) => () => {
      throw Object.assign(new Error(code), { code });
    };
    assert.equal(isPidAlive(4242, { kill: () => true }), true);
    assert.equal(isPidAlive(4242, { kill: killWith("EPERM") }), true);
    assert.equal(isPidAlive(4242, { kill: killWith("ESRCH") }), false);
    const signalled = [];
    for (const bad of [0, -1, 1.5, NaN, undefined, "7"]) assert.equal(isPidAlive(bad, { kill: (pid) => signalled.push(pid) }), false, String(bad));
    assert.deepEqual(signalled, []);
  });
});
