// A thread the user has taken over: nothing the bot runs posts into it (send, steered or folded, answer, approve,
// compact, interrupt, stop, next) until handback, also from a command that started before the takeover, unless
// --despite-takeover. A stand-in backend whose threads are not CLI sessions (as T3's).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as send } from "../lib/cli/commands/send.js";
import { run as answer } from "../lib/cli/commands/answer.js";
import { run as approve } from "../lib/cli/commands/approve.js";
import { run as compact } from "../lib/cli/commands/compact.js";
import { run as interrupt } from "../lib/cli/commands/interrupt.js";
import { run as stop } from "../lib/cli/commands/stop.js";
import { run as next } from "../lib/cli/commands/next.js";
import { runCommand } from "../lib/cli/run-command.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { takeoverThread } from "../lib/sessions/thread-actions.js";
import { updateTakeover } from "../lib/state/takeover-store.js";
import { readSentLog } from "../lib/state/sent-log.js";
import { setBotName } from "../lib/state/bots.js";
import { getThread, upsertThread } from "../lib/state/thread-store.js";
import { withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";

const THREAD = "th_1";

/**
 * A backend whose threads are plain (no CLI session), logging what reached it (`posted`). `onConnect` runs when the
 * command connects (past its first takeover check) and `beforePost` inside a send or compact just before its
 * beforeDispatch (past any upload): each stands in for a takeover that lands while the command is already running.
 */
function fakeBackend() {
  const posted = [];
  const hooks = { beforePost: null, onConnect: null };
  const pre = async () => hooks.beforePost?.();
  const backend = {
    name: "heldable",
    connect: async () => (await hooks.onConnect?.(), {}),
    projects: { list: async () => [], add: async () => ({}) },
    threads: {
      list: async () => [],
      get: async (_s, id) => ({ id }),
      snapshot: async () => ({}),
      resolveId: async (_s, id) => id,
      owns: (_s, id) => String(id).startsWith("th_"),
    },
    turns: {
      launchOptions: () => ({}),
      launch: async () => ({}),
      send: async (_s, threadId, _text, opts) => {
        await pre();
        opts.beforeDispatch?.("m_1");
        posted.push(["send", threadId]);
        return { messageId: "m_1" };
      },
      landing: async () => ({ landed: "steered" }),
      wait: async () => ({}),
    },
    requests: {
      answer: async (_s, { threadId, beforeDispatch }) => (beforeDispatch?.(), posted.push(["answer", threadId]), { requestId: "req_1" }),
      approve: async (_s, { threadId, beforeDispatch }) => (beforeDispatch?.(), posted.push(["approve", threadId]), { requestId: "req_2" }),
      pending: async () => [],
    },
    control: {
      interrupt: async (_s, threadId) => (posted.push(["interrupt", threadId]), {}),
      stop: async (_s, threadId) => (posted.push(["stop", threadId]), { runActive: false }),
      compact: async (_s, threadId, opts) => {
        await pre();
        opts.beforeDispatch?.("m_c");
        posted.push(["compact", threadId]);
        return { ok: true, threadId, messageId: "m_c" };
      },
    },
    organize: { settle: async () => ({}), unsettle: async () => ({}), archive: async () => ({}), unarchive: async () => ({}), rename: async () => ({}), fork: async () => ({}) },
  };
  return { backend, posted, hooks };
}

async function inHome(fn) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-takeover-send-"));
  const fake = fakeBackend();
  const unregister = registerBackend(fake.backend);
  try {
    return await withHome(home, async () => {
      process.env[BACKEND_ENV] = "heldable";
      setBotName(BOT_ID, "CoreBot");
      upsertThread({ bot: BOT_ID, threadId: THREAD, backend: "heldable", title: "CoreBot · Fix", createdAt: new Date().toISOString() });
      return await fn(fake);
    });
  } finally {
    unregister();
  }
}

const takeOver = (state = "taken-over") => updateTakeover(THREAD, () => ({ bot: BOT_ID, state, since: new Date().toISOString(), at: new Date().toISOString() }));
const refused = (e) => e.code === "session-taken-over" && /taken it over/.test(e.message) && /handback --bot \S+ --thread th_1/.test(e.message) && /--despite-takeover/.test(e.message);
const sendIt = (flags = {}, values = {}) => send({ values: { bot: BOT_ID, thread: THREAD, prompt: "Carry on", ...values }, flags, lists: {} });

/** Each posting command, as a bot runs it, with `flags` added. */
const COMMANDS = {
  send: (flags) => sendIt(flags),
  answer: (flags) => answer({ values: { bot: BOT_ID, thread: THREAD, answer: "yes" }, flags, positional: ["answer"], lists: {} }, "answer"),
  approve: (flags) => approve({ values: { bot: BOT_ID, thread: THREAD, decision: "accept" }, flags, positional: ["approve"], lists: {} }, "approve"),
  compact: (flags) => compact({ values: { bot: BOT_ID, thread: THREAD }, flags, lists: {} }),
  interrupt: (flags) => interrupt({ values: { bot: BOT_ID, thread: THREAD }, flags, lists: {} }),
  stop: (flags) => stop({ values: { bot: BOT_ID, thread: THREAD }, flags, lists: {} }),
};

describe("posting into a taken-over thread", () => {
  for (const [name, runIt] of Object.entries(COMMANDS)) {
    it(`${name} refuses while it is taken over, says to hand it back first, and posts nothing`, () =>
      inHome(async (fake) => {
        takeOver();
        await assert.rejects(runIt({}), refused);
        await assert.rejects(runIt({ "any-thread": true }), refused, "--any-thread is not the override");
        assert.deepEqual(fake.posted, []);
      }));

    it(`${name} refuses when the takeover lands after the command started (checked at send time)`, () =>
      inHome(async (fake) => {
        // The command was already past its first check when the user took the thread over: as a wake's run that
        // started before the takeover.
        fake.hooks.onConnect = () => takeoverThread({ bot: BOT_ID, thread: THREAD, action: "takeover" });
        await assert.rejects(runIt({}), refused);
        assert.deepEqual(fake.posted, []);
      }));

    it(`${name} posts anyway with --despite-takeover, and again normally after handback`, () =>
      inHome(async (fake) => {
        takeOver();
        await runIt({ "despite-takeover": true });
        assert.deepEqual(fake.posted, [[name, THREAD]]);
        await takeoverThread({ bot: BOT_ID, thread: THREAD, action: "handback" });
        await runIt({});
        assert.deepEqual(fake.posted, [[name, THREAD], [name, THREAD]]);
      }));
  }

  it("answer and approve hand the backend a check it runs right before each answer goes out", () =>
    inHome(async (fake) => {
      for (const name of ["answer", "approve"]) {
        fake.backend.requests[name] = async (_s, { beforeDispatch }) => {
          takeOver();
          beforeDispatch();
          fake.posted.push([name, THREAD]);
          return { requestId: "req_x" };
        };
        await assert.rejects(COMMANDS[name]({}), refused);
        updateTakeover(THREAD, () => null);
      }
      assert.deepEqual(fake.posted, []);
    }));

  for (const name of ["send", "compact"]) {
    it(`${name} refuses a takeover that lands inside the backend, just before the message is dispatched`, () =>
      inHome(async (fake) => {
        fake.hooks.beforePost = () => takeoverThread({ bot: BOT_ID, thread: THREAD, action: "takeover" });
        await assert.rejects(COMMANDS[name]({}), refused);
        assert.deepEqual(fake.posted, []);
        assert.deepEqual(readSentLog(BOT_ID).threads[THREAD]?.messages ?? [], [], "not in the sent log");
      }));
  }

  it("a refused send records nothing and frees its --key: the same key sends once the thread is handed back", () =>
    inHome(async (fake) => {
      fake.hooks.beforePost = () => takeOver();
      await assert.rejects(sendIt({}, { key: "k-1" }), refused);
      assert.deepEqual(readSentLog(BOT_ID).threads[THREAD]?.messages ?? [], [], "not in the sent log");
      fake.hooks.beforePost = null;
      await takeoverThread({ bot: BOT_ID, thread: THREAD, action: "handback" });
      const out = await sendIt({}, { key: "k-1" });
      assert.equal(out.replayed, undefined);
      assert.deepEqual(fake.posted, [["send", THREAD]]);
    }));

  it("a retry with the --key of a send that went out replays it, though the thread was taken over since", () =>
    inHome(async (fake) => {
      await sendIt({}, { key: "k-2" });
      takeOver();
      const again = await sendIt({}, { key: "k-2" });
      assert.equal(again.replayed, true);
      assert.deepEqual(fake.posted, [["send", THREAD]], "sent once");
      // A new key is a new message: refused.
      await assert.rejects(sendIt({}, { key: "k-3" }), refused);
    }));

  it("a send --keep-open refused by a takeover at send time leaves the thread unmarked", () =>
    inHome(async (fake) => {
      fake.hooks.beforePost = () => takeOver();
      await assert.rejects(sendIt({ "keep-open": true }), refused);
      assert.notEqual(getThread(THREAD).keepOpen, true);
    }));

  it("a send with --despite-takeover still says the user has it", () =>
    inHome(async () => {
      takeOver();
      const out = await sendIt({ "despite-takeover": true });
      assert.equal(out.takeover.state, "taken-over");
    }));

  it("a thread the user only stepped into (paused, not a CLI session) is still sent into, saying so", () =>
    inHome(async (fake) => {
      takeOver("paused");
      const out = await sendIt();
      assert.equal(out.takeover.state, "paused");
      assert.deepEqual(fake.posted, [["send", THREAD]]);
    }));

  it("the CLI takes --despite-takeover as a flag and reports the refusal's code", async () => {
    assert.equal(parseArgv(["send", "--despite-takeover", "--bot", "b"]).flags["despite-takeover"], true);
    await inHome(async (fake) => {
      takeOver();
      const out = await runCommand(parseArgv(["send", "--bot", BOT_ID, "--thread", THREAD, "--prompt", "Carry on"]), { ensureThreadStore: () => {}, ensureWatcherRunning: () => {} }).catch((e) => e);
      assert.equal(out?.code ?? out?.failure?.code, "session-taken-over");
      assert.deepEqual(fake.posted, []);
    });
  });
});

describe("next on a taken-over finished thread", () => {
  const record = { bot: BOT_ID, threadId: THREAD, backend: "heldable", worktreePath: "/Users/me/dev/app-wt-CoreBot-1", branch: "feature", state: "active" };
  const deps = (order, { onLaunch } = {}) => ({
    resolveThread: async (raw) => ({ threadId: raw }),
    getThread: (id) => (id === THREAD ? record : null),
    selectedBackend: "heldable",
    existsSync: () => true,
    organizeThread: async ({ thread, action }) => (order.push(`${action} ${thread}`), { threadId: thread, action }),
    launch: async (parsed) => {
      order.push("launch");
      // launch refuses a flag it doesn't know: next keeps its own to itself.
      assert.equal(Object.hasOwn(parsed.flags, "despite-takeover"), false);
      await onLaunch?.();
      return { ok: true, threadId: "th_next" };
    },
  });
  const values = (o = {}) => ({ bot: BOT_ID, thread: THREAD, title: "Next step", prompt: "Do the next step", ...o });

  it("refuses before settling or launching anything, unless --despite-takeover", () =>
    inHome(async () => {
      takeOver();
      const order = [];
      await assert.rejects(next({ values: values(), flags: {}, lists: {} }, "next", deps(order)), refused);
      await assert.rejects(next({ values: values({ branch: "feature-2" }), flags: {}, lists: {} }, "next", deps(order)), refused);
      assert.deepEqual(order, []);
      await next({ values: values(), flags: { "despite-takeover": true }, lists: {} }, "next", deps(order));
      assert.deepEqual(order, ["launch", `settle ${THREAD}`]);
      order.length = 0;
      await next({ values: values({ branch: "feature-2" }), flags: { "despite-takeover": true }, lists: {} }, "next", deps(order));
      assert.deepEqual(order, [`settle ${THREAD}`, "launch"]);
    }));

  it("taken over during the launch: launched, but the finished thread is left unsettled with a warning", () =>
    inHome(async () => {
      const order = [];
      const out = await next({ values: values(), flags: {}, lists: {} }, "next", deps(order, { onLaunch: () => takeOver() }));
      assert.deepEqual(order, ["launch"]);
      assert.equal(out.settledThreadId, null);
      assert.ok(out.warnings.some((w) => /taken thread th_1 over/.test(w)));
    }));

  it("a retry with the --key of a launch that went through still replays it, taken over since", () =>
    inHome(async () => {
      takeOver();
      const order = [];
      // Another command's key is not a replay: refused as usual.
      await assert.rejects(next({ values: values({ key: "n-1" }), flags: {}, lists: {} }, "next", { ...deps(order), readKey: () => ({ command: "send", result: { ok: true } }) }), refused);
      assert.deepEqual(order, []);
      const out = await next({ values: values({ key: "n-1" }), flags: {}, lists: {} }, "next", { ...deps(order), readKey: () => ({ command: "launch", result: { ok: true, threadId: "th_next" } }) });
      assert.equal(out.threadId, "th_next");
      assert.deepEqual(order, ["launch"], "the launch replays; the taken-over thread is not settled");
      assert.ok(out.warnings.some((w) => /taken thread th_1 over/.test(w)));
    }));

  it("--despite-takeover stays next's own: launch's flag check refuses it", async () => {
    const { KNOWN_LAUNCH_FLAGS } = await import("../lib/cli/launch/check.js");
    assert.equal(KNOWN_LAUNCH_FLAGS.has("despite-takeover"), false, "so next must not pass it on (the launch stub checks it doesn't)");
  });

  it("--dry-run lists it as a takeover problem", () =>
    inHome(async () => {
      takeOver();
      const out = await next({ values: values(), flags: { "dry-run": true }, lists: {} }, "next", { ...deps([]), launch: undefined }).catch((e) => e);
      const problems = out.problems ?? out.details?.problems ?? out.failure?.problems ?? [];
      assert.ok(problems.some((p) => p.check === "takeover" && p.code === "session-taken-over"), JSON.stringify(out).slice(0, 400));
    }));
});
