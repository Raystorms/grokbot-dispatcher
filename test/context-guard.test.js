// send's cold-and-large guard (lib/context-guard.js): a thread is refused only when its prompt cache has gone cold AND
// its context is over the limit; the refusal hands over a prompt built without the old thread. T3's and Claude Code's
// readings, the notify.json settings, and send end to end on a stand-in backend.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as send } from "../lib/cli/commands/send.js";
import { failureFields } from "../lib/cli/run-command.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { setBotName } from "../lib/state/bots.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { normalizeNotifyConfig } from "../lib/state/notify-config.js";
import { notifyConfigPath } from "../lib/paths.js";
import {
  buildHandoffPrompt,
  contextVerdict,
  DEFAULT_CACHE_MINUTES,
  DEFAULT_CONTEXT_MAX_TOKENS,
  resolveContextGuard,
} from "../lib/context-guard.js";
import { contextOfProjection } from "../lib/backend/t3/context.js";
import { transcriptContext } from "../lib/backend/claude/transcript.js";
import { withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";

const NOW = Date.parse("2026-03-01T12:00:00.000Z");
const minutesAgo = (m) => new Date(NOW - m * 60_000).toISOString();
const guard = resolveContextGuard({});

describe("contextVerdict: only cold and large together refuse", () => {
  const info = (over) => ({ provider: "claude", active: false, lastActivityAt: minutesAgo(90), tokens: 250_000, ...over });

  it("refuses a cold thread over the limit", () => {
    const v = contextVerdict(info(), guard, NOW);
    assert.deepEqual([v.cold, v.large, v.refuse, v.idleMinutes, v.cacheMinutes], [true, true, true, 90, 60]);
  });

  it("lets a warm large thread, a cold small one, a running one and an unknown one go on", () => {
    assert.equal(contextVerdict(info({ lastActivityAt: minutesAgo(30) }), guard, NOW).refuse, false);
    assert.equal(contextVerdict(info({ tokens: 150_000 }), guard, NOW).refuse, false);
    assert.equal(contextVerdict(info({ tokens: DEFAULT_CONTEXT_MAX_TOKENS }), guard, NOW).refuse, false);
    assert.equal(contextVerdict(info({ active: true }), guard, NOW).refuse, false);
    assert.equal(contextVerdict(info({ tokens: null }), guard, NOW).refuse, false);
    assert.equal(contextVerdict(info({ lastActivityAt: null }), guard, NOW).refuse, false);
  });

  it("takes the limit and each provider's cache lifetime from notify.json's contextGuard", () => {
    const config = normalizeNotifyConfig({ bots: {}, contextGuard: { maxTokens: 100_000, cacheMinutes: { codex: 10, claude: "x", __proto__: 1 } } });
    assert.deepEqual(config.contextGuard, { maxTokens: 100_000, cacheMinutes: { codex: 10 } });
    const g = resolveContextGuard(config);
    assert.equal(g.maxTokens, 100_000);
    assert.equal(g.cacheMinutes("codex"), 10);
    assert.equal(g.cacheMinutes("claude"), DEFAULT_CACHE_MINUTES);
    assert.equal(contextVerdict(info({ provider: "codex", lastActivityAt: minutesAgo(15), tokens: 120_000 }), g, NOW).refuse, true);
    assert.equal(contextVerdict(info({ provider: "claude", lastActivityAt: minutesAgo(15), tokens: 120_000 }), g, NOW).refuse, false);
    assert.equal(normalizeNotifyConfig({ bots: {}, contextGuard: { maxTokens: -1 } }).contextGuard, undefined);
    // Under one token after flooring: the default, never "every thread is large".
    assert.equal(normalizeNotifyConfig({ bots: {}, contextGuard: { maxTokens: 0.5 } }).contextGuard, undefined);
    assert.equal(resolveContextGuard({ contextGuard: { maxTokens: 0.5 } }).maxTokens, DEFAULT_CONTEXT_MAX_TOKENS);
  });
});

/** A T3 projection: one run on one provider thread, with the given context usage and turns. */
function projection({ contextUsage = null, turns = [], runStatus = "completed", items } = {}) {
  return {
    projection: {
      runs: [{ id: "run_1", ordinal: 1, status: runStatus, providerThreadId: "pt_1", completedAt: minutesAgo(200) }],
      providerThreads: [
        { id: "pt_0", driver: "codex", updatedAt: minutesAgo(1), contextUsage: { usedTokens: 1 } },
        { id: "pt_1", driver: "claudeAgent", updatedAt: minutesAgo(120), contextUsage },
      ],
      providerTurns: turns,
      visibleTurnItems: items ?? [
        { position: 1, item: { type: "user_message", text: "Fix the login bug" } },
        { position: 2, item: { type: "assistant_message", text: "Looking." } },
        { position: 3, item: { type: "user_message", text: "Carry on" } },
        { position: 4, item: { type: "assistant_message", text: "Pushed the fix; tests pass." } },
      ],
    },
  };
}

describe("T3: context.of from the thread projection", () => {
  it("uses the context size T3 reports, and the latest run's provider thread", () => {
    const out = contextOfProjection(
      projection({
        contextUsage: { usedTokens: 230_000 },
        turns: [
          { id: "t1", providerThreadId: "pt_1", ordinal: 1, startedAt: minutesAgo(130), completedAt: minutesAgo(125) },
          { id: "t0", providerThreadId: "pt_0", ordinal: 1, completedAt: minutesAgo(1) },
        ],
      }),
    );
    assert.deepEqual(out, {
      provider: "claude",
      active: false,
      lastActivityAt: minutesAgo(125),
      tokens: 230_000,
      tokensFrom: "reported",
      firstPrompt: "Fix the login bug",
      lastReply: "Pushed the fix; tests pass.",
    });
  });

  it("estimates the size from the last turn's token usage when T3 reports none", () => {
    const turns = [
      { id: "t1", providerThreadId: "pt_1", ordinal: 1, completedAt: minutesAgo(140), tokenUsage: { usedTokens: 90_000, updatedAt: minutesAgo(140) } },
      // T3 counts cached input inside inputTokens: never added twice.
      { id: "t2", providerThreadId: "pt_1", ordinal: 2, completedAt: minutesAgo(130), tokenUsage: { usedTokens: 0, inputTokens: 120_000, cachedInputTokens: 110_000, outputTokens: 5_000, updatedAt: minutesAgo(129) } },
    ];
    const out = contextOfProjection(projection({ turns }));
    assert.deepEqual([out.tokens, out.tokensFrom, out.lastActivityAt], [125_000, "estimate", minutesAgo(129)]);
  });

  it("measures the thread's active provider conversation (a model change) over the latest run's", () => {
    const p = projection({ contextUsage: { usedTokens: 250_000 } });
    p.projection.thread = { activeProviderThreadId: "pt_0" };
    const out = contextOfProjection(p);
    assert.deepEqual([out.provider, out.tokens], ["codex", 1]);
  });

  it("knows no size from a turn a compaction came after", () => {
    const turns = [{ id: "t1", providerThreadId: "pt_1", ordinal: 1, completedAt: minutesAgo(140), tokenUsage: { usedTokens: 260_000, updatedAt: minutesAgo(140) } }];
    const items = [
      { position: 1, item: { type: "user_message", text: "Fix it" } },
      { position: 2, item: { type: "compaction", status: "completed", completedAt: minutesAgo(120) } },
    ];
    assert.equal(contextOfProjection(projection({ turns, items })).tokens, null);
    assert.equal(contextOfProjection(projection({ turns })).tokens, 260_000);
  });

  it("takes what a compaction left, the compaction's own call included, from the thread's items", () => {
    // The /compact run's own provider turn read the whole old context; the compaction item (in turnItems) ends after
    // that turn started and says what it left.
    const turns = [{ id: "t1", providerThreadId: "pt_1", ordinal: 1, startedAt: minutesAgo(121), completedAt: minutesAgo(120), tokenUsage: { usedTokens: 260_000, updatedAt: minutesAgo(120) } }];
    const p = projection({ turns, contextUsage: { usedTokens: 260_000 } });
    p.projection.turnItems = [{ type: "compaction", status: "completed", completedAt: minutesAgo(120), afterTokenCount: 30_000 }];
    assert.deepEqual([contextOfProjection(p).tokens, contextOfProjection(p).tokensFrom], [30_000, "estimate"]);
    delete p.projection.turnItems[0].afterTokenCount;
    assert.equal(contextOfProjection(p).tokens, null);
  });

  it("redacts the first prompt and last reply it hands over", () => {
    const items = [{ position: 1, item: { type: "user_message", text: "use token 0123456789abcdef0123456789abcdef" } }];
    assert.ok(!contextOfProjection(projection({ items })).firstPrompt.includes("0123456789abcdef0123456789abcdef"));
  });

  it("counts a running run as warm, and knows nothing of a thread with no usage", () => {
    assert.equal(contextOfProjection(projection({ runStatus: "running", contextUsage: { usedTokens: 300_000 } })).active, true);
    assert.equal(contextOfProjection(projection({ runStatus: "queued", contextUsage: { usedTokens: 300_000 } })).active, true);
    assert.deepEqual([contextOfProjection(projection()).tokens, contextOfProjection(projection()).tokensFrom], [null, null]);
  });
});

describe("Claude Code: context.of from the transcript", () => {
  const assistant = (uuid, parent, at, usage, text = "ok") => ({ type: "assistant", uuid, parentUuid: parent, timestamp: at, message: { content: [{ type: "text", text }], usage } });
  const user = (uuid, parent, at, text) => ({ type: "user", uuid, parentUuid: parent, timestamp: at, message: { content: text } });

  it("estimates the size from the last reply's usage, cached reads included, and takes the newest time", () => {
    const records = [
      user("u1", null, minutesAgo(200), "Fix the login bug"),
      assistant("a1", "u1", minutesAgo(199), { input_tokens: 5, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 10 }),
      user("u2", "a1", minutesAgo(100), "Carry on"),
      assistant("a2", "u2", minutesAgo(95), { input_tokens: 3, cache_creation_input_tokens: 2000, cache_read_input_tokens: 240_000, output_tokens: 500 }, "Done."),
    ];
    assert.deepEqual(transcriptContext(records), { lastActivityAt: minutesAgo(95), tokens: 242_503, firstPrompt: "Fix the login bug", lastReply: "Done." });
  });

  it("knows no size after a compaction that no reply has followed", () => {
    const records = [
      user("u1", null, minutesAgo(200), "Fix it"),
      assistant("a1", "u1", minutesAgo(199), { input_tokens: 250_000, output_tokens: 10 }),
      { type: "system", subtype: "compact_boundary", uuid: "s1", parentUuid: null, logicalParentUuid: "a1", timestamp: minutesAgo(150) },
      { ...user("u2", "s1", minutesAgo(150), "Summary of the conversation so far"), isCompactSummary: true },
    ];
    assert.equal(transcriptContext(records).tokens, null);
  });
});

describe("Claude Code: a transcript longer than the tail read", () => {
  it("takes the first prompt from the file's start", async () => {
    const { readTranscriptContext } = await import("../lib/backend/claude/transcript.js");
    const dir = mkdtempSync(path.join(os.tmpdir(), "gd-transcript-"));
    try {
      const file = path.join(dir, "s.jsonl");
      const line = (r) => `${JSON.stringify(r)}
`;
      let text = line({ type: "user", uuid: "u0", parentUuid: null, timestamp: minutesAgo(300), message: { content: "The real task" } });
      let parent = "u0";
      for (let i = 1; i <= 40; i++) {
        text += line({ type: "assistant", uuid: `a${i}`, parentUuid: parent, timestamp: minutesAgo(300 - i), message: { content: [{ type: "text", text: "x".repeat(200) }], usage: { input_tokens: 1, cache_read_input_tokens: 230_000, output_tokens: 1 } } });
        text += line({ type: "user", uuid: `u${i}`, parentUuid: `a${i}`, timestamp: minutesAgo(300 - i), message: { content: `Carry on ${i}` } });
        parent = `u${i}`;
      }
      text += line({ type: "assistant", uuid: "last", parentUuid: parent, timestamp: minutesAgo(200), message: { content: [{ type: "text", text: "Done." }], usage: { input_tokens: 1, cache_read_input_tokens: 230_000, output_tokens: 1 } } });
      writeFileSync(file, text);
      const out = readTranscriptContext({ sessionId: "s", file, tailMax: 4000 });
      assert.deepEqual([out.firstPrompt, out.lastReply, out.tokens], ["The real task", "Done.", 230_002]);

    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildHandoffPrompt", () => {
  it("is made of the branch, the PR, the original prompt and the last reply", () => {
    const text = buildHandoffPrompt({
      threadId: "th_1",
      rec: { title: "CoreBot · Fix", branch: "fix/login", worktreePath: "/Users/me/app-wt-1", prUrls: ["https://github.com/example/app/pull/7"] },
      firstPrompt: "Fix the login bug",
      lastReply: "Pushed the fix; tests pass.",
    });
    for (const part of ["th_1", "Branch: fix/login", "/Users/me/app-wt-1", "Pull request: https://github.com/example/app/pull/7", "Fix the login bug", "Pushed the fix; tests pass."]) {
      assert.ok(text.includes(part), part);
    }
  });
});

/** A backend whose one thread's context the test sets, with a log of what reached it. */
function fakeBackend(state) {
  const calls = [];
  const backend = {
    name: "contexty",
    connect: async () => ({}),
    threads: {
      list: async () => [],
      get: async (_s, id) => ({ id, settled: false }),
      snapshot: async () => ({}),
      resolveId: async (_s, id) => id,
      owns: (_s, id) => String(id).startsWith("th_"),
    },
    context: {
      of: async (_s, threadId) => {
        calls.push(["context", threadId]);
        if (state.contextError) throw new Error("unreachable");
        if (state.contextHangs) return new Promise(() => {});
        return state.context;
      },
    },
    turns: {
      launchOptions: () => ({ required: [] }),
      launch: async () => ({}),
      send: async (_s, threadId, _text, opts) => {
        calls.push(["send", threadId]);
        opts.beforeDispatch?.("m_1");
        return { messageId: "m_1" };
      },
      landing: async () => ({ landed: "started" }),
      wait: async () => ({}),
    },
  };
  return { backend, calls };
}

async function inHome(context, fn, { config } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "gd-context-"));
  const state = { context };
  const fake = fakeBackend(state);
  const unregister = registerBackend(fake.backend);
  try {
    return await withHome(home, async () => {
      process.env[BACKEND_ENV] = "contexty";
      setBotName(BOT_ID, "CoreBot");
      if (config) writeFileSync(notifyConfigPath(), JSON.stringify(config));
      upsertThread({ bot: BOT_ID, threadId: "th_1", backend: "contexty", title: "CoreBot · Fix", branch: "fix/login", prUrls: ["https://github.com/example/app/pull/7"], createdAt: new Date().toISOString() });
      upsertThread({ bot: "GuideBot", threadId: "th_2", backend: "contexty", title: "GuideBot · Other", branch: "other", createdAt: new Date().toISOString() });
      return await fn(fake, state);
    });
  } finally {
    unregister();
    rmSync(home, { recursive: true, force: true });
  }
}

const cold = () => ({ provider: "claude", active: false, lastActivityAt: new Date(Date.now() - 2 * 3600_000).toISOString(), tokens: 260_000, tokensFrom: "reported", firstPrompt: "Fix the login bug", lastReply: "Pushed the fix." });
const sendTo = (flags = {}, values = {}, deps = {}) => send({ values: { bot: BOT_ID, thread: "th_1", prompt: "Carry on", ...values }, flags, lists: {} }, "send", deps);

describe("send into a cold, large thread", () => {
  it("refuses with context-cold-large, sends nothing, and writes the handoff for next", () =>
    inHome(cold(), async (fake) => {
      const err = await sendTo().then(
        () => assert.fail("sent"),
        (e) => e,
      );
      assert.equal(err.code, "context-cold-large");
      assert.match(err.message, /fresh thread and settle this one/);
      assert.deepEqual(fake.calls.map((c) => c[0]), ["context"]);
      const out = failureFields(err);
      assert.equal(out.code, "context-cold-large");
      assert.deepEqual([out.context.tokens, out.context.tokensFrom, out.context.maxTokens, out.context.cacheMinutes], [260_000, "reported", 200_000, 60]);
      assert.ok(existsSync(out.handoff.file));
      const handoff = readFileSync(out.handoff.file, "utf8");
      for (const part of ["Branch: fix/login", "pull/7", "Fix the login bug", "Pushed the fix."]) assert.ok(handoff.includes(part), part);
      assert.match(out.next, new RegExp(`^next --bot ${BOT_ID} --thread th_1 --title <title> --prompt-file `));
    }));

  it("sends with --force-context (a real flag of the CLI)", () =>
    inHome(cold(), async (fake) => {
      assert.equal(parseArgv(["send", "--force-context"]).flags["force-context"], true);
      const out = await sendTo({ "force-context": true });
      assert.equal(out.landed, "started");
      assert.deepEqual(fake.calls.map((c) => c[0]), ["send"]);
    }));

  it("sends into a warm large thread, a cold small one, and one whose context can't be read", () =>
    inHome(cold(), async (fake, state) => {
      state.context = { ...cold(), lastActivityAt: new Date(Date.now() - 10 * 60_000).toISOString() };
      assert.equal((await sendTo()).landed, "started");
      state.context = { ...cold(), tokens: 50_000 };
      assert.equal((await sendTo()).landed, "started");
      state.contextError = true;
      assert.equal((await sendTo()).landed, "started");
      assert.deepEqual(fake.calls.filter((c) => c[0] === "send").length, 3);
    }));

  it("follows notify.json: a larger limit lets the same thread go on", () =>
    inHome(cold(), async (fake) => {
      assert.equal((await sendTo()).landed, "started");
      assert.deepEqual(fake.calls.map((c) => c[0]), ["context", "send"]);
    }, { config: { bots: {}, contextGuard: { maxTokens: 300_000 } } }));

  it("frees a --key it claimed, so the same key goes out once the bot forces it", () =>
    inHome(cold(), async () => {
      await assert.rejects(sendTo({}, { key: "ctx-1" }), (e) => e.code === "context-cold-large");
      const out = await sendTo({ "force-context": true }, { key: "ctx-1" });
      assert.equal(out.landed, "started");
      assert.equal(out.replayed, undefined);
    }));

  it("gives no next for another bot's thread, which next can't replace", () =>
    inHome(cold(), async (fake) => {
      const err = await sendTo({ "any-thread": true }, { thread: "th_2" }).then(
        () => assert.fail("sent"),
        (e) => e,
      );
      assert.equal(err.code, "context-cold-large");
      assert.equal(failureFields(err).next, undefined);
      assert.match(err.message, /isn't this bot's thread/);
      assert.ok(failureFields(err).handoff.file);
      assert.deepEqual(fake.calls.map((c) => c[0]), ["context"]);
    }));

  it("refuses a thread the user has taken over as such first, with --key too", () =>
    inHome(cold(), async (fake) => {
      const { updateTakeover } = await import("../lib/state/takeover-store.js");
      updateTakeover("th_1", () => ({ bot: BOT_ID, state: "taken-over", since: new Date().toISOString(), at: new Date().toISOString() }));
      await assert.rejects(sendTo({}, { key: "ctx-2" }), (e) => e.code === "session-taken-over");
      assert.deepEqual(fake.calls.filter((c) => c[0] === "context"), []);
    }));

  it("lets the send go on when the reading takes too long", () =>
    inHome(cold(), async (_fake, state) => {
      state.contextHangs = true;
      const out = await sendTo({}, {}, { contextGuard: { timeoutMs: 50 } });
      assert.equal(out.landed, "started");
    }));
});
