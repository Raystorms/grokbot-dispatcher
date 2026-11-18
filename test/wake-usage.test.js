// Over 400 lines: one feature (the wake's `usage` block) end to end, from the cache files through the 30 s cache and timeout to every watcher POST, sharing one set of cache fixtures.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildUsageBlock,
  createUsageReader,
  providerKey,
  threadInstanceId,
  USAGE_MAX_BYTES,
  USAGE_MAX_INSTANCES,
  USAGE_MAX_WINDOWS,
} from "../lib/wake/usage.js";
// The accounts come from T3's provider caches, as the t3 backend's wake reader reads them.
import { readUsageAccounts, usageAccount } from "../lib/backend/t3/usage.js";
import { createWatcherCore } from "../lib/watcher/core/index.js";

const NOW = Date.parse("2026-10-24T00:00:00.000Z");
const FUTURE = "2026-10-24T05:00:00.000Z";
const LATER = "2026-10-30T18:11:24Z";
const PAST = "2026-10-02T22:10:00.487Z";

function cacheFile({ instanceId, driver, displayName = instanceId, email = null, windows = null, unavailable, enabled = true, extra = {} }) {
  return {
    instanceId,
    driver,
    displayName,
    enabled,
    auth: { status: "authenticated", ...(email ? { email } : {}) },
    ...(windows || unavailable
      ? { usageLimits: { checkedAt: "2026-10-23T23:59:00.000Z", ...(windows ? { windows } : {}), ...(unavailable ? { unavailable } : {}) } }
      : {}),
    ...extra,
  };
}

const CLAUDE = cacheFile({
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  displayName: "Claude",
  email: "me@example.com",
  windows: [
    { id: "five_hour", label: "Session", kind: "session", usedPercent: 52, resetsAt: FUTURE },
    { id: "seven_day", label: "Weekly", kind: "weekly", usedPercent: 62, resetsAt: LATER },
  ],
});
const CODEX = cacheFile({
  instanceId: "codex",
  driver: "codex",
  displayName: "Codex-Work",
  windows: [
    { id: "primary", label: "Session", kind: "session", usedPercent: 4, resetsAt: FUTURE },
    { id: "secondary", label: "Weekly", kind: "weekly", usedPercent: 1, resetsAt: LATER },
  ],
});
const UNSUPPORTED = cacheFile({ instanceId: "claudeAgent_personal", driver: "claudeAgent", unavailable: { reason: "unsupported" } });

const accountsOf = (...files) => files.map((f) => usageAccount(f, f.instanceId));

describe("wake usage block", () => {
  it("keys instances by provider with percent left and ISO 8601 UTC resets, and points at the thread's own", () => {
    const block = buildUsageBlock(accountsOf(CLAUDE, CODEX, UNSUPPORTED), { instanceId: "codex", at: "2026-10-23T23:59:30.000Z", nowMs: NOW });
    assert.equal(block.at, "2026-10-23T23:59:30.000Z");
    assert.deepEqual(block.self, { instanceId: "codex", provider: "codex" });
    assert.deepEqual(block.claude.claudeAgent, {
      name: "Claude",
      email: "me@example.com",
      checkedAt: "2026-10-23T23:59:00.000Z",
      minPercentLeft: 38,
      windows: [
        { id: "five_hour", label: "Session", kind: "session", percentLeft: 48, resetsAt: FUTURE },
        { id: "seven_day", label: "Weekly", kind: "weekly", percentLeft: 38, resetsAt: "2026-10-30T18:11:24.000Z" },
      ],
    });
    assert.equal(block.codex.codex.minPercentLeft, 96);
    assert.equal(block.codex.codex.email, undefined, "no email when the cache has none");
    // An instance without limits is left out cleanly.
    assert.equal(block.claude.claudeAgent_personal, undefined);
  });

  it("leaves Codex out when no Codex instance reports limits, and says the thread's own instance isn't listed", () => {
    const codexUnsupported = cacheFile({ instanceId: "codex", driver: "codex", unavailable: { reason: "unsupported" } });
    const block = buildUsageBlock(accountsOf(CLAUDE, codexUnsupported), { instanceId: "codex", nowMs: NOW });
    assert.equal("codex" in block, false);
    assert.deepEqual(block.self, { instanceId: "codex", provider: null });
    assert.equal(buildUsageBlock(accountsOf(CLAUDE), { nowMs: NOW }).self, null);
  });

  it("marks a window past its reset as expired and keeps it out of minPercentLeft", () => {
    const stale = cacheFile({
      instanceId: "claudeAgent_work",
      driver: "claudeAgent",
      windows: [
        { id: "five_hour", kind: "session", usedPercent: 2, resetsAt: PAST },
        { id: "seven_day", kind: "weekly", usedPercent: 70, resetsAt: PAST },
      ],
    });
    const block = buildUsageBlock(accountsOf(stale, CLAUDE), { nowMs: NOW });
    const work = block.claude.claudeAgent_work;
    assert.deepEqual(work.windows.map((w) => w.expired), [true, true]);
    assert.equal(work.minPercentLeft, null);
    assert.equal(block.claude.claudeAgent.windows.some((w) => w.expired), false);
  });

  it("stays bounded, and the cap never drops the thread's own instance", () => {
    const many = Array.from({ length: USAGE_MAX_INSTANCES + 10 }, (_, i) =>
      cacheFile({
        instanceId: `codex_${String(i).padStart(2, "0")}`,
        driver: "codex",
        displayName: "x".repeat(500),
        windows: Array.from({ length: 10 }, (_, j) => ({ id: `w${j}`, label: "y".repeat(500), usedPercent: j, resetsAt: FUTURE })),
      }),
    );
    const own = many.at(-1).instanceId;
    const block = buildUsageBlock(accountsOf(...many), { instanceId: own, nowMs: NOW });
    const listed = Object.keys(block.codex);
    assert.equal(listed[0], own, "the thread's own instance comes first");
    assert.deepEqual(block.self, { instanceId: own, provider: "codex" });
    assert.equal(listed.length + block.more, many.length, "what is left out is counted");
    for (const entry of Object.values(block.codex)) {
      assert.equal(entry.windows.length, USAGE_MAX_WINDOWS);
      assert.ok(entry.name.length <= 60 && entry.windows.every((w) => w.label.length <= 60));
    }
    assert.ok(Buffer.byteLength(JSON.stringify(block)) <= USAGE_MAX_BYTES, `usage block is ${JSON.stringify(block).length} bytes`);
    // Small entries: the instance cap applies.
    const small = Array.from({ length: USAGE_MAX_INSTANCES + 4 }, (_, i) =>
      cacheFile({ instanceId: `c${i}`, driver: "codex", windows: [{ id: "p", usedPercent: 1, resetsAt: FUTURE }] }),
    );
    const capped = buildUsageBlock(accountsOf(...small), { nowMs: NOW });
    assert.equal(Object.keys(capped.codex).length, USAGE_MAX_INSTANCES);
    assert.equal(capped.more, 4);
  });

  it("fits a real set of accounts whole, with no `more`", () => {
    const accounts = ["claudeAgent", "claudeAgent_b", "claudeAgent_work", "codex", "codex_work", "codex_secondary"].map((id) =>
      ({ ...(id.startsWith("codex") ? CODEX : CLAUDE), instanceId: id, displayName: "ChatGPT - Personal", auth: { email: "someone.long.name@example.com" } }),
    );
    const block = buildUsageBlock(accountsOf(...accounts), { instanceId: "codex_work", nowMs: NOW });
    assert.equal(block.more, undefined);
    assert.equal(Object.keys(block.claude).length + Object.keys(block.codex).length, 6);
  });

  it("never lets a driver or instance id overwrite the block's own fields", () => {
    const odd = [
      cacheFile({ instanceId: "x", driver: "at", windows: [{ id: "p", usedPercent: 1, resetsAt: FUTURE }] }),
      cacheFile({ instanceId: "__proto__", driver: "codex", windows: [{ id: "p", usedPercent: 1, resetsAt: FUTURE }] }),
    ];
    const block = buildUsageBlock(accountsOf(...odd), { at: "2026-10-23T23:59:30.000Z", nowMs: NOW });
    assert.equal(block.at, "2026-10-23T23:59:30.000Z");
    assert.equal("codex" in block, false);
    assert.equal(Object.getPrototypeOf(block), Object.prototype);
  });

  it("counts every window in minPercentLeft and keeps the tightest ones when the list is cut", () => {
    const five = cacheFile({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      windows: [10, 10, 10, 10, 100].map((used, i) => ({ id: `w${i}`, usedPercent: used, resetsAt: FUTURE })),
    });
    const entry = buildUsageBlock(accountsOf(five), { nowMs: NOW }).claude.claudeAgent;
    assert.equal(entry.minPercentLeft, 0);
    assert.equal(entry.windows.length, USAGE_MAX_WINDOWS);
    assert.ok(entry.windows.some((w) => w.id === "w4" && w.percentLeft === 0), "the exhausted window is listed");
    assert.deepEqual(entry.windows.map((w) => w.id), ["w0", "w1", "w2", "w4"], "kept in their original order");
  });

  it("maps T3 drivers to stable provider keys", () => {
    const keyOf = (driver) => providerKey(usageAccount(cacheFile({ instanceId: "x", driver }), "x").provider);
    assert.equal(keyOf("claudeAgent"), "claude");
    assert.equal(keyOf("codex"), "codex");
    assert.equal(keyOf("cur$sor"), "cursor");
    assert.equal(keyOf(""), null);
    assert.equal(keyOf(undefined), null);
    assert.equal(keyOf("self"), null);
  });

  it("keys any backend's accounts by their provider, as a safe payload key", () => {
    assert.equal(providerKey("claude"), "claude");
    assert.equal(providerKey("cur$sor"), "cursor");
    assert.equal(providerKey("more"), null, "never a field of the block");
    const block = buildUsageBlock(
      [{ instanceId: "main", provider: "claude", displayName: "Main", limitsAvailable: true, windows: [{ id: "5h", remainingPercent: 40, resetsAt: FUTURE }] }],
      { instanceId: "main", nowMs: NOW },
    );
    assert.deepEqual(block.self, { instanceId: "main", provider: "claude" });
    assert.equal(block.claude.main.minPercentLeft, 40);
  });

  it("finds the thread's instance on the shell thread, else its model selection, else the launch log", () => {
    assert.equal(threadInstanceId({ providerInstanceId: "codex_work" }), "codex_work");
    assert.equal(threadInstanceId({ modelSelection: { instanceId: "claudeAgent" } }), "claudeAgent");
    assert.equal(threadInstanceId(undefined, { instanceId: "codex" }), "codex");
    assert.equal(threadInstanceId(null, null), null);
  });
});

describe("wake usage: reading the provider caches", () => {
  it("reads every cache like `grokbot-dispatcher usage`, skips broken files, and copies no secrets", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-usage-"));
    try {
      const secretive = {
        ...CODEX,
        auth: { status: "authenticated", accessToken: "sk-secret-token", refreshToken: "rt-secret", apiKey: "key-secret" },
        setup: { env: { OPENAI_API_KEY: "sk-also-secret" } },
      };
      writeFileSync(path.join(dir, "codex.json"), JSON.stringify(secretive));
      writeFileSync(path.join(dir, "claudeAgent.json"), JSON.stringify(CLAUDE));
      writeFileSync(path.join(dir, "broken.json"), "{ not json");
      writeFileSync(path.join(dir, "notes.txt"), "ignored");
      const accounts = await readUsageAccounts({ cachesDir: dir });
      assert.deepEqual(accounts.map((a) => a.instanceId).sort(), ["claudeAgent", "codex"]);
      const block = buildUsageBlock(accounts, { instanceId: "codex", nowMs: NOW });
      assert.equal(block.codex.codex.checkedAt, "2026-10-23T23:59:00.000Z");
      const text = JSON.stringify(block);
      for (const secret of ["sk-secret-token", "rt-secret", "key-secret", "sk-also-secret", "accessToken", "apiKey"]) {
        assert.equal(text.includes(secret), false, `payload leaks ${secret}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a missing caches folder as no instances", async () => {
    assert.deepEqual(await readUsageAccounts({ cachesDir: path.join(tmpdir(), "gd-no-such-dir-usage") }), []);
  });
});

describe("wake usage: cache, timeout and failure", () => {
  const clock = (start = NOW) => {
    let t = start;
    return { now: () => t, advance: (ms) => (t += ms) };
  };

  it("reuses one read within the cache window and reads again after it", async () => {
    const c = clock();
    let reads = 0;
    const reader = createUsageReader({ read: async () => (reads++, accountsOf(CLAUDE)), ttlMs: 30_000, now: c.now });
    const first = await reader.forWake("claudeAgent");
    c.advance(10_000);
    const second = await reader.forWake("codex");
    assert.equal(reads, 1);
    assert.equal(second.at, first.at, "`at` is when the numbers were read");
    assert.deepEqual(second.self, { instanceId: "codex", provider: null }, "the pointer is per wake, not cached");
    c.advance(25_000);
    await reader.forWake("claudeAgent");
    assert.equal(reads, 2);
  });

  it("shares one read between wakes that ask at the same time", async () => {
    let reads = 0;
    let release;
    const reader = createUsageReader({ read: () => (reads++, new Promise((r) => (release = () => r(accountsOf(CODEX))))), timeoutMs: 5000, now: () => NOW });
    const both = Promise.all([reader.forWake("codex"), reader.forWake("codex")]);
    await new Promise((r) => setImmediate(r));
    release();
    const [a, b] = await both;
    assert.equal(reads, 1);
    assert.equal(a.codex.codex.minPercentLeft, 96);
    assert.deepEqual(a, b);
  });

  it("gives up on a slow read within the timeout and sends an error marker, then uses the read once it lands", async () => {
    let release;
    let reads = 0;
    // On the fixtures' clock: their windows reset at fixed times, which the real clock passes.
    const reader = createUsageReader({ read: () => (reads++, new Promise((r) => (release = () => r(accountsOf(CLAUDE))))), timeoutMs: 50, now: () => NOW });
    const started = Date.now();
    const usage = await reader.forWake("claudeAgent");
    assert.ok(Date.now() - started < 1000, "the wake is not held past the timeout");
    assert.equal(usage.error, "timeout");
    assert.ok(!Number.isNaN(Date.parse(usage.at)));
    assert.equal("claude" in usage, false);
    release();
    await new Promise((r) => setImmediate(r));
    const next = await reader.forWake("claudeAgent");
    assert.equal(reads, 1, "the late read filled the cache");
    assert.equal(next.claude.claudeAgent.minPercentLeft, 38);
  });

  it("does not share a read that never settles past the cache window", async () => {
    const c = clock();
    let reads = 0;
    const reader = createUsageReader({
      read: () => (++reads === 1 ? new Promise(() => {}) : Promise.resolve(accountsOf(CODEX))),
      ttlMs: 30_000,
      timeoutMs: 20,
      now: c.now,
    });
    assert.equal((await reader.forWake("codex")).error, "timeout");
    assert.equal((await reader.forWake("codex")).error, "timeout", "within the window it is still shared");
    assert.equal(reads, 1);
    c.advance(31_000);
    const fresh = await reader.forWake("codex");
    assert.equal(reads, 2, "a fresh read was started");
    assert.equal(fresh.codex.codex.minPercentLeft, 96);
  });

  it("never rejects: a failed read sends an error marker and the next wake tries again", async () => {
    let fail = true;
    const reader = createUsageReader({ read: async () => {
      if (fail) throw new Error("EACCES: permission denied, scandir");
      return accountsOf(CODEX);
    }, now: () => NOW });
    const usage = await reader.forWake("codex");
    assert.equal(usage.error, "unavailable");
    assert.equal(JSON.stringify(usage).includes("EACCES"), false, "no local error text in the payload");
    fail = false;
    assert.equal((await reader.forWake("codex")).codex.codex.minPercentLeft, 96);
    const bad = createUsageReader({ read: async () => "nonsense" });
    assert.equal((await bad.forWake(null)).error, "unavailable");
  });
});

describe("wake usage: on every watcher POST", () => {
  const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };
  const AFTER = "2026-10-21T08:00:00.000Z";
  const thread = (id, extra = {}) => ({
    id,
    projectId: "proj_1",
    title: `T ${id}`,
    status: "completed",
    latestRunId: `run_${id}`,
    latestRunCompletedAt: AFTER,
    pendingRuntimeRequest: null,
    providerInstanceId: "claudeAgent_work",
    ...extra,
  });
  function setup(usageForWake, extra = {}) {
    const posts = [];
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const core = createWatcherCore({
      // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
      wakeDefaults: { wakePolicy: "all" },
      state,
      baseline: false,
      persist: () => {},
      readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
      readConfig: () => ({ bots: { CoreBot: ENTRY } }),
      post: async (_entry, payload) => (posts.push(payload), { ok: true, status: 200, attempts: 1 }),
      log: () => {},
      now: () => Date.parse(AFTER) + 60_000,
      usageForWake,
      ...extra,
    });
    return { core, posts, state };
  }

  it("adds the usage block, asked for the thread's own instance", async () => {
    const asked = [];
    const { core, posts } = setup(async (instanceId) => (asked.push(instanceId), { at: AFTER, self: { instanceId, provider: "claude" } }));
    core.applyHttpSnapshot({ threads: [thread("a")] });
    await core.evaluate();
    assert.equal(posts.length, 1);
    assert.deepEqual(asked, ["claudeAgent_work"]);
    assert.deepEqual(posts[0].usage, { at: AFTER, self: { instanceId: "claudeAgent_work", provider: "claude" } });
    assert.equal(posts[0].status, "completed");
  });

  it("checks the thread again after usage is read: settled meanwhile, the wake as planned is not sent, the final wake is", async () => {
    let release;
    const { core, posts } = setup(() => new Promise((r) => (release = r)));
    core.applyHttpSnapshot({ threads: [thread("a")] });
    const done = core.evaluate();
    await new Promise((r) => setImmediate(r));
    assert.equal(typeof release, "function", "usage is being read");
    core.applyHttpSnapshot({ threads: [thread("a", { settledAt: AFTER })] });
    const first = release;
    first({ at: AFTER, self: null });
    await done;
    assert.equal(posts.length, 0, "the wake as planned stopped at the check");
    for (let i = 0; i < 10 && release === first; i++) await new Promise((r) => setImmediate(r));
    assert.notEqual(release, first, "the final wake reads usage in turn");
    release({ at: AFTER, self: null });
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });

  it("drops a wake without a result block whose state was recorded while usage was read", async () => {
    let release;
    const { core, posts, state } = setup(() => new Promise((r) => (release = r)));
    const question = thread("a", { status: "running", activeRunId: "run_a", pendingRuntimeRequest: { id: "req_1", kind: "user_input", createdAt: AFTER } });
    core.applyHttpSnapshot({ threads: [question] });
    const done = core.evaluate();
    await new Promise((r) => setImmediate(r));
    assert.equal(typeof release, "function", "usage is being read");
    // e.g. a handback recorded this question as its baseline meanwhile.
    state.threads.a = { bot: "CoreBot", key: "question:req_1", status: "question-pending", at: AFTER, outcome: "handed-back" };
    release({ at: AFTER, self: null });
    await done;
    assert.equal(posts.length, 0);
  });

  it("does not POST if this watcher lost its lock while usage was read", async () => {
    let release;
    let owns = true;
    const { core, posts } = setup(() => new Promise((r) => (release = r)), { canSend: () => owns });
    core.applyHttpSnapshot({ threads: [thread("a")] });
    const done = core.evaluate();
    await new Promise((r) => setImmediate(r));
    owns = false;
    release({ at: AFTER, self: null });
    await done;
    assert.equal(posts.length, 0);
  });

  it("still sends the wake, without usage, when the usage lookup itself fails", async () => {
    const { core, posts } = setup(async () => {
      throw new Error("boom");
    });
    core.applyHttpSnapshot({ threads: [thread("a")] });
    await core.evaluate();
    assert.equal(posts.length, 1);
    assert.equal("usage" in posts[0], false);
    assert.equal(posts[0].status, "completed");
  });

  it("is unchanged when no usage reader is wired in", async () => {
    const { core, posts } = setup(undefined);
    core.applyHttpSnapshot({ threads: [thread("a")] });
    await core.evaluate();
    assert.equal("usage" in posts[0], false);
  });
});
