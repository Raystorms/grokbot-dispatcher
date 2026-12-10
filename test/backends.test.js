// Over 400 lines: the backend contract, the t3 backend against a fake T3, and the static checks that keep T3 code behind the contract (import guards, old paths).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertBackend,
  backendName,
  BACKEND_ENV,
  CAPABILITIES,
  findBackend,
  knownBackends,
  loadBackends,
  openWorker,
  registerBackend,
  selectBackend,
} from "../lib/backend/index.js";
import { UnsupportedCapabilityError } from "../lib/backend/errors.js";
import { BUILTIN_BACKENDS, lazyBackend } from "../lib/backend/builtins.js";
import { DEFAULT_BACKEND } from "../lib/backend/default.js";
import { t3Backend, threadSummary } from "../lib/backend/t3/backend.js";
import { codeDirs } from "../lib/watcher/supervisor.js";
import { readAutoResumeOptOuts } from "../lib/state/auto-resume-store.js";
import { cliEnv, withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { dynamicImportsIn, importsIn, loadsIn } from "./import-scan.js";

const CLI = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const TOKEN = `${"a".repeat(20)}.${"b".repeat(20)}`;

/** A backend with only the groups given (every method of each), recording calls. */
function fakeBackend(name, groups, { connect } = {}) {
  const calls = [];
  const backend = { name, connect: connect ?? (async ({ bot }) => ({ bot, secret: "s3cret" })) };
  for (const group of groups) {
    backend[group] = Object.fromEntries(
      CAPABILITIES[group].map((m) => [
        m,
        async (session, ...args) => {
          calls.push({ group, m, bot: session.bot, args, creds: await session.connect() });
          return { group, m };
        },
      ]),
    );
  }
  return { backend, calls };
}

describe("backend contract", () => {
  it("groups the worker side into named capabilities, each a fixed list of methods", () => {
    assert.deepEqual(Object.keys(CAPABILITIES), [
      "auth", "health", "projects", "threads", "progress", "context", "turns", "messages", "requests", "control", "handoff",
      "models", "organize", "snooze", "limits", "usage", "instances", "runs", "worktrees", "events",
    ]);
    for (const methods of Object.values(CAPABILITIES)) {
      assert.ok(methods.length > 0);
      assert.equal(new Set(methods).size, methods.length);
    }
    assert.ok(Object.isFrozen(CAPABILITIES));
  });

  it("refuses a backend without a lower-case name or connect", () => {
    assert.throws(() => assertBackend(null), /lower-case name/);
    assert.throws(() => assertBackend({ name: "Bad", connect() {} }), /lower-case name/);
    assert.throws(() => assertBackend({ name: "x" }), /needs connect/);
  });

  it("refuses a group supported only in part, and an unknown group", () => {
    const partial = { name: "x", connect() {}, threads: { list() {}, get() {} } };
    assert.throws(() => assertBackend(partial), /supports threads only in part \(missing snapshot, resolveId, owns\)/);
    assert.throws(() => assertBackend({ name: "x", connect() {}, telepathy: {} }), /unknown capability group "telepathy"/);
  });

  it("accepts a backend with no capability at all (everything unsupported)", () => {
    const bare = { name: "bare", connect: async () => ({}) };
    assert.equal(assertBackend(bare), bare);
    assert.deepEqual(Object.keys(CAPABILITIES).filter((g) => bare[g] !== undefined), []);
  });

  it("a worker reads the session once, reuses it, and reads it again after reset or a failure", async () => {
    let reads = 0;
    let failNext = true;
    const { backend, calls } = fakeBackend("counting", ["threads"], {
      connect: async ({ bot }) => {
        reads++;
        if (failNext) {
          failNext = false;
          throw new Error("no token yet");
        }
        return { bot, n: reads };
      },
    });
    const worker = openWorker({ bot: "grok", backend });
    await assert.rejects(worker.connect(), /no token yet/);
    assert.equal(await worker.connect(), undefined, "connect() never hands the credentials to the caller");
    await worker.threads.list({ archived: true });
    await worker.threads.get("th1");
    assert.equal(reads, 2);
    assert.deepEqual(calls.map((c) => [c.m, c.bot, c.creds.n]), [["list", "grok", 2], ["get", "grok", 2]]);
    assert.deepEqual(calls[0].args, [{ archived: true }]);
    worker.reset();
    await worker.threads.snapshot("th1");
    assert.equal(reads, 3);
  });

  it("a session read superseded by reset() and failing late does not drop the newer session", async () => {
    let reads = 0;
    let rejectFirst;
    const { backend } = fakeBackend("racing", ["threads"], {
      connect: ({ bot }) => {
        reads++;
        if (reads === 1) return new Promise((_, reject) => (rejectFirst = reject));
        return Promise.resolve({ bot, n: reads });
      },
    });
    const worker = openWorker({ bot: "grok", backend });
    const first = worker.connect();
    await new Promise((r) => setImmediate(r));
    worker.reset();
    await worker.connect();
    rejectFirst(new Error("old token refused"));
    await assert.rejects(first, /old token refused/);
    await worker.threads.list();
    assert.equal(reads, 2, "the newer session is still used");
  });
});

describe("backend selection", () => {
  it("defaults to t3 with no configuration", () => {
    assert.equal(DEFAULT_BACKEND, "t3");
    assert.equal(BACKEND_ENV, "GROKBOT_DISPATCHER_BACKEND");
    assert.equal(backendName({ env: {} }), "t3");
    assert.equal(backendName({ env: { GROKBOT_DISPATCHER_BACKEND: "  " } }), "t3");
    assert.equal(backendName({ env: { GROKBOT_DISPATCHER_BACKEND: " T3 " } }), "t3");
    assert.equal(selectBackend({ env: {} }), findBackend("t3"));
    assert.equal(selectBackend({ env: {} }).name, "t3");
    assert.equal(openWorker({ bot: "grok", env: {} }).backend, "t3");
    assert.deepEqual(knownBackends(), ["t3", "claude", "codex"]);
  });

  it("an unknown backend name fails clearly, naming the known ones", () => {
    assert.throws(
      () => openWorker({ env: { GROKBOT_DISPATCHER_BACKEND: "claude-direct" } }),
      (e) => e.code === "unknown-backend" && /Unknown backend "claude-direct" \(known: t3, claude, codex\); check GROKBOT_DISPATCHER_BACKEND/.test(e.message),
    );
  });

  it("a registered backend can be selected by name, and removed again", () => {
    const { backend } = fakeBackend("direct", ["threads"]);
    const remove = registerBackend(backend);
    try {
      assert.throws(() => registerBackend(backend), /already registered/);
      assert.equal(openWorker({ env: { GROKBOT_DISPATCHER_BACKEND: "direct" } }).backend, "direct");
    } finally {
      remove();
    }
    assert.deepEqual(knownBackends(), ["t3", "claude", "codex"]);
  });
});

describe("the built-in backends' descriptors (lib/backend/builtins.js)", () => {
  it("name each backend's groups and own ids as its code does, so the contract answers them before loading it", async () => {
    const loaded = await loadBackends();
    assert.deepEqual(loaded.map((b) => b.name), knownBackends());
    assert.equal(loaded[0], t3Backend);
    const ids = ["thread:project:p:" + BOT_ID, BOT_ID, `claude-${BOT_ID}`, `CLAUDE-${BOT_ID}`, `codex-${BOT_ID}`, `CODEX-${BOT_ID.toUpperCase()}`, "th_1", "", null, 7];
    for (const [i, descriptor] of BUILTIN_BACKENDS.entries()) {
      const real = loaded[i];
      const lazy = findBackend(descriptor.name);
      assert.equal(assertBackend(lazy), lazy);
      assert.deepEqual(Object.keys(lazy).filter((key) => key !== "name" && key !== "connect"), Object.keys(CAPABILITIES).filter((g) => real[g] !== undefined), descriptor.name);
      for (const id of ids) assert.equal(lazy.threads.owns(null, id), real.threads.owns(null, id), `${descriptor.name} owns ${id}`);
    }
    // Loaded (as the watcher has them before it starts), the methods taken at once answer at once, as the backend does.
    const worker = openWorker({ backend: findBackend("t3") });
    assert.equal(typeof worker.usage.wakeReader().forWake, "function");
    assert.deepEqual(Object.keys(worker.events.messageIds()).sort(), ["commandId", "messageId"]);
  });

  it("load the backend once, on first use, and hold it to the contract and the descriptor", async () => {
    const { backend: real } = fakeBackend("lazy", ["threads", "runs"]);
    let loads = 0;
    const descriptor = { name: "lazy", groups: ["threads", "runs"], owns: (id) => id === "lazy-1", load: async () => (loads++, real) };
    const { backend, load } = lazyBackend(descriptor, CAPABILITIES, assertBackend);
    const worker = openWorker({ bot: "grok", backend });
    assert.equal(worker.supports("threads"), true);
    assert.equal(worker.supports("events"), false);
    assert.equal(worker.threads.owns("lazy-1"), true, "answered without loading");
    assert.equal(loads, 0);
    assert.throws(() => worker.runs.ordinal("r1"), /not loaded yet, and runs\.ordinal answers at once/);
    assert.deepEqual(await worker.threads.list(), { group: "threads", m: "list" });
    assert.deepEqual(await worker.runs.ordinal("r1"), { group: "runs", m: "ordinal" }, "straight through once loaded");
    assert.equal(await load(), real);
    assert.equal(loads, 1);
    for (const [bad, why] of [[{ ...real, name: "other" }, /doesn't match its descriptor/], [{ ...real, runs: undefined }, /doesn't match its descriptor/], [{ ...real, runs: {} }, /supports runs only in part/]]) {
      const broken = lazyBackend({ ...descriptor, load: async () => bad }, CAPABILITIES, assertBackend).backend;
      await assert.rejects(openWorker({ backend: broken }).threads.list(), why);
      await assert.rejects(openWorker({ backend: broken }).connect(), why);
    }
  });
});

describe("the default t3 backend", () => {
  it("supports every capability group, whole, except handoff (T3 holds nothing open for the user to take over)", () => {
    assert.equal(assertBackend(t3Backend), t3Backend);
    const groups = Object.keys(CAPABILITIES).filter((g) => g !== "handoff");
    assert.deepEqual(Object.keys(CAPABILITIES).filter((g) => t3Backend[g] !== undefined), groups);
    const worker = openWorker({ env: {} });
    for (const group of groups) assert.equal(worker.supports(group), true, group);
    assert.equal(worker.supports("handoff"), false);
  });

  it("translates a T3 shell thread into the neutral summary", () => {
    const shellThread = {
      id: "thread:p:1",
      title: "Grok · fix",
      projectId: "p",
      status: "idle",
      settledAt: null,
      settledOverride: "settled",
      archivedAt: "2026-10-01T00:00:00Z",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt" },
      worktreePath: "C:\\wt",
      branch: "feature/x",
      latestRunId: "r9",
    };
    assert.deepEqual(threadSummary(shellThread), {
      id: "thread:p:1",
      title: "Grok · fix",
      projectId: "p",
      status: "idle",
      settled: true,
      archived: true,
      holdsWorktree: false,
      instanceId: "codex",
      model: "gpt",
      worktreePath: "C:\\wt",
      branch: "feature/x",
    });
    const bare = threadSummary({ id: "t2" });
    assert.equal(bare.settled, false);
    assert.equal(bare.archived, false);
    assert.equal(bare.model, undefined);
  });
});

describe("an unsupported capability", () => {
  it("fails with a clear error naming the backend, the capability and the call, never silently", async () => {
    const { backend, calls } = fakeBackend("partial", ["threads", "messages"]);
    const worker = openWorker({ bot: "grok", backend });
    assert.equal(worker.supports("threads"), true);
    assert.equal(worker.supports("limits"), false);
    assert.throws(
      () => worker.limits.autoResume("th1", { off: false }),
      (e) =>
        e instanceof UnsupportedCapabilityError &&
        e.code === "unsupported-capability" &&
        e.backend === "partial" &&
        e.capability === "limits" &&
        e.method === "autoResume" &&
        e.message === 'The "partial" backend does not support limits (limits.autoResume was called)',
    );
    // Inside a command (an async function), it rejects like any other failure.
    await assert.rejects((async () => worker.worktrees.prepare({ botId: "grok" }))(), { code: "unsupported-capability" });
    // Every method of every missing group throws; the supported ones still work.
    for (const group of Object.keys(CAPABILITIES).filter((g) => !["threads", "messages"].includes(g))) {
      for (const m of CAPABILITIES[group]) assert.throws(() => worker[group][m](), { code: "unsupported-capability" }, `${group}.${m}`);
    }
    assert.deepEqual(await worker.messages.read("th1", {}), { group: "messages", m: "read" });
    assert.equal(calls.length, 1);
  });

  it("the CLI reports it with its code, like other known failures", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-backend-"));
    const env = cliEnv(home, { GROKBOT_DISPATCHER_BACKEND: "nope" });
    const out = await runCli(["projects"], env);
    assert.equal(out.code, 1);
    assert.equal(out.json.ok, false);
    assert.equal(out.json.code, "unknown-backend");
    assert.match(out.json.error, /Unknown backend "nope" \(known: t3, claude, codex\)/);
  });
});

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
      let json = null;
      try {
        json = JSON.parse(stdout.trim().split("\n").pop() ?? "");
      } catch {
        json = null;
      }
      resolve({ code: error ? error.code : 0, json, stdout, stderr });
    });
  });
}

/** A fake T3 (HTTP only) and a home with a token for bot "grok"; `env` for the CLI, `withHome` for in-process calls. */
async function fakeT3({ shell, threads = {} }) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, protocol: req.headers["x-t3-orchestration-protocol"] });
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/orchestration/shell") return res.end(JSON.stringify(shell));
    const m = /^\/api\/orchestration\/threads\/(.+)$/.exec(req.url);
    if (m && threads[decodeURIComponent(m[1])]) return res.end(JSON.stringify(threads[decodeURIComponent(m[1])]));
    res.statusCode = 404;
    res.end(JSON.stringify({ message: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const home = mkdtempSync(path.join(tmpdir(), "gd-backend-t3-"));
  const t3 = path.join(home, ".t3");
  for (const d of [path.join(t3, "userdata"), path.join(t3, "caches"), path.join(home, ".grokbot-dispatcher")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(t3, "userdata", "server-runtime.json"), JSON.stringify({ port: server.address().port }));
  writeFileSync(path.join(home, ".grokbot-dispatcher", "t3-shared.token"), `${TOKEN}\n`);
  return { server, seen, home, env: cliEnv(home), withHome: (fn) => withHome(home, fn) };
}

describe("the t3 backend through the contract (fake T3)", () => {
  const live = { id: "thread:p:aaaa1111", title: "grok · one", projectId: "p", status: "idle", settledAt: "2026-10-02T00:00:00Z", providerInstanceId: "codex", modelSelection: { model: "gpt" } };
  const archived = { id: "thread:p:bbbb2222", title: "grok · two", projectId: "p", status: "completed", archivedAt: "2026-10-03T00:00:00Z" };
  const shell = {
    projects: [{ id: "p", title: "game", workspaceRoot: "C:\\game", extra: "not listed" }],
    threads: [live],
    archivedThreads: [archived],
  };
  const detail = {
    projection: {
      thread: { title: "grok · one", modelSelection: { model: "gpt" }, providerInstanceId: "codex", settledAt: "2026-10-02T00:00:00Z" },
      runs: [{ id: "r1", ordinal: 1, status: "completed" }],
      runtimeRequests: [],
      turnItems: [],
      visibleTurnItems: [
        { position: 0, item: { id: "u1", messageId: "m-u1", type: "user_message", text: "hello", status: "completed", startedAt: "2026-10-01T00:00:00Z" } },
        { position: 1, item: { id: "a1", type: "assistant_message", text: "done", status: "completed", startedAt: "2026-10-01T00:00:01Z" } },
      ],
    },
  };

  it("lists projects, threads and reads a thread, sending the bot's token only to T3", async () => {
    const t3 = await fakeT3({ shell, threads: { [live.id]: detail } });
    try {
      await t3.withHome(async () => {
        const worker = openWorker({ bot: "grok", env: {} });
        await worker.connect();
        assert.deepEqual(await worker.projects.list(), [{ id: "p", title: "game", workspaceRoot: "C:\\game" }]);
        assert.deepEqual((await worker.threads.list()).map((t) => t.id), [live.id]);
        const all = await worker.threads.list({ archived: true });
        assert.deepEqual(all.map((t) => [t.id, t.settled, t.archived]), [[live.id, true, false], [archived.id, false, true]]);
        assert.equal((await worker.threads.get(archived.id)).status, "completed");
        assert.equal(await worker.threads.get("thread:p:missing"), null);
        assert.equal(await worker.threads.resolveId("bbbb"), archived.id);
        // The bot's own records are read only once the thread is fetched (a message sent meanwhile is the bot's).
        let seenAtLocal = null;
        const { view, cursor } = await worker.messages.read(live.id, {
          local: () => {
            seenAtLocal = t3.seen.map((r) => r.url);
            return { cursor: undefined, sent: { messages: new Map([["m-u1", "grok"]]), requests: new Map() } };
          },
        });
        assert.equal(seenAtLocal.at(-1), `/api/orchestration/threads/${encodeURIComponent(live.id)}`);
        assert.equal(view.items[0].from, "grok");
        assert.deepEqual(view.items.map((i) => [i.role, i.text]), [["user", "hello"], ["assistant", "done"]]);
        assert.equal(view.settled, true);
        assert.equal(cursor.itemId, "a1");
        const results = JSON.stringify([view, all]);
        assert.doesNotMatch(results, new RegExp(TOKEN.slice(0, 10)));
      });
      assert.ok(t3.seen.length >= 5);
      for (const req of t3.seen) {
        assert.equal(req.auth, `Bearer ${TOKEN}`);
        assert.equal(req.protocol, "2");
      }
    } finally {
      t3.server.close();
    }
  });

  it("auto-resume --off opts a thread out for later limit stops, even when it isn't stopped now; without --off, back in", async () => {
    const t3 = await fakeT3({ shell, threads: { [live.id]: detail } });
    const deps = { autoResumeFile: path.join(t3.home, ".grokbot-dispatcher", "auto-resume.json") };
    try {
      const off = await runCli(["auto-resume", "--bot", BOT_ID, "--thread", live.id, "--off", "--any-thread"], t3.env);
      assert.deepEqual(off.json, { ok: true, threadId: live.id, autoResume: false, optOut: true, limited: false }, off.stdout + off.stderr);
      assert.equal(readAutoResumeOptOuts(deps)[live.id].off, true);
      const on = await runCli(["auto-resume", "--bot", BOT_ID, "--thread", live.id, "--any-thread"], t3.env);
      assert.deepEqual(on.json, { ok: true, threadId: live.id, autoResume: true, optOut: false, limited: false }, on.stdout + on.stderr);
      assert.deepEqual(readAutoResumeOptOuts(deps), {});
    } finally {
      t3.server.close();
    }
  });

  it("the CLI prints the same JSON as before for projects, threads, read and usage", async () => {
    const t3 = await fakeT3({ shell, threads: { [live.id]: detail } });
    upsertThread(
      { bot: BOT_ID, threadId: archived.id, projectId: "p", title: "grok · two", createdAt: "2026-10-01T00:00:00Z" },
      { dir: path.join(t3.home, ".grokbot-dispatcher"), now: () => Date.parse("2026-10-02T00:00:00Z") },
    );
    try {
      const projects = await runCli(["projects"], t3.env);
      assert.deepEqual(projects.json, { ok: true, projects: [{ id: "p", title: "game", workspaceRoot: "C:\\game" }] });
      const threads = await runCli(["threads"], t3.env);
      assert.deepEqual(threads.json, { ok: true, threads: [{ id: live.id, title: "grok · one", projectId: "p", status: "idle" }] });
      const mine = await runCli(["threads", "--bot", BOT_ID], t3.env);
      assert.deepEqual(mine.json, {
        ok: true,
        bot: BOT_ID,
        // Added with agent IDs: the bot's display name (none kept here).
        botName: null,
        threads: [
          {
            threadId: archived.id,
            // Added since: the record's backend (one launched naming none is t3's), and from the thread store its
            // bot, when it last changed and its state there.
            bot: BOT_ID,
            backend: "t3",
            title: "grok · two",
            projectId: "p",
            createdAt: "2026-10-01T00:00:00Z",
            updatedAt: "2026-10-02T00:00:00.000Z",
            state: "active",
            status: "completed",
            liveTitle: "grok · two",
            settled: false,
            archived: true,
          },
        ],
      });
      const read = await runCli(["read", "aaaa1111", "--bot", BOT_ID], t3.env);
      assert.equal(read.json.ok, true, read.stdout);
      assert.equal(read.json.threadId, live.id);
      assert.deepEqual(read.json.items.map((i) => i.text), ["hello", "done"]);
      const again = await runCli(["read", live.id, "--bot", BOT_ID], t3.env);
      assert.equal(again.json.count, 0);
      const usage = await runCli(["usage"], t3.env);
      assert.equal(usage.json.ok, true);
      for (const out of [projects, threads, mine, read, again, usage]) assert.doesNotMatch(out.stdout, new RegExp(TOKEN.slice(0, 10)));
    } finally {
      t3.server.close();
    }
  });

  it("an install with only a per-bot key keeps working: the first command adopts it as the shared key", async () => {
    const t3 = await fakeT3({ shell });
    const data = path.join(t3.home, ".grokbot-dispatcher");
    const shared = path.join(data, "t3-shared.token");
    // As an install from before the key was shared: one <bot>.token, no shared key file.
    writeFileSync(path.join(data, "grok.token"), readFileSync(shared, "utf8"));
    rmSync(shared);
    try {
      const projects = await runCli(["projects"], t3.env);
      assert.equal(projects.json?.ok, true, projects.stdout);
      assert.equal(readFileSync(shared, "utf8"), `${TOKEN}\n`);
      assert.equal(readFileSync(path.join(data, "grok.token"), "utf8"), `${TOKEN}\n`, "the old file is kept");
      const auth = await runCli(["auth", "--bot", BOT_ID], t3.env);
      assert.deepEqual(auth.json, { ok: true, bot: BOT_ID, tokenPath: shared, created: false, skipped: true, expiresAt: null });
      for (const out of [projects, auth]) assert.doesNotMatch(out.stdout, new RegExp(TOKEN.slice(0, 10)));
    } finally {
      t3.server.close();
    }
  });
});

describe("commands and the watcher reach T3 only through the contract", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const read = (rel) => readFileSync(path.join(root, rel), "utf8");
  /** What `rel` imports and the names it takes (importsIn in test/import-scan.js). */
  const importsOf = (rel) => importsIn(read(rel), rel);

  it("sees the names a module takes from a module it loads when it runs", () => {
    const src = [
      'const { a, b: c, f = 1 } = await import("../../backend/t3/x.js");',
      'const d = (await import("../../backend/t3/y.js")).e;',
      'const whole = await import("./z.js");',
      '/** @param {import("node:net").Socket} s */',
      '// const { hidden } = await import("../backend/t3/commented.js");',
    ].join("\n");
    assert.deepEqual(dynamicImportsIn(src, "lib/cli/commands/w.js"), [
      { from: "lib/backend/t3/x.js", names: ["a", "b", "f"] },
      { from: "lib/backend/t3/y.js", names: ["e"] },
      { from: "lib/cli/commands/z.js", names: [] },
    ]);
    const lazy = importsOf("lib/cli/run-command.js");
    assert.ok(lazy.some((i) => i.from === "lib/state/thread-store-migrate.js" && i.names.includes("ensureThreadStore")), "the scan sees run-command's own");
  });
  /** The t3 backend's modules: T3's transport, session and T3-only operations, for lib/backend/t3/ alone to use. */
  const isT3 = (from) => from.startsWith("lib/backend/t3/");
  /**
   * Where moved modules lived before: the backend before lib/backend/, the wake, usage, worktree and
   * CLI modules before lib/wake/, lib/usage/, lib/worktree/ and lib/cli/, the watcher and its state
   * before lib/watcher/ and lib/state/, the env helper before it left lib/cli/ (lib/env.js), and T3's
   * usage reads, usage-limit resume and pause delivery before they moved into lib/backend/t3/, the watcher's
   * feeds before T3's stream moved into lib/backend/t3/shell-stream.js and the poll loop into lib/watcher/, and the
   * thread logs and Settled sections before the thread store (lib/state/thread-store.js). Nothing may come back
   * there (no aliases).
   */
  const OLD_PATHS = [
    "backends", "t3-client.js", "ws-rpc.js", "manifest.js", "auth.js", "token-pick.js", "config.js", "launch.js",
    "attachments.js", "send-landing.js", "thread-manage.js", "thread-read.js", "thread-compact.js", "thread-control.js",
    "thread-id.js", "thread-access.js", "thread-wait.js", "project-add.js", "orchestration-constants.js",
    "wake-format.js", "wake-result.js", "wake-usage.js", "risk-hint.js", "usage.js", "usage-limit.js", "usage-pause.js",
    "worktree.js", "worktree-jobs.js", "worktree-busy.js", "local-branch.js", "git-runner.js", "commands",
    "parse-args.js", "output.js", "backend/t3/thread-access.js", "watcher.js", "watcher-core.js", "notify-state.js",
    "cli/env.js", "cli/thread-access.js",
    "sent-log.js", "thread-log.js", "state/thread-log.js", "state/settled-store.js", "limit-resume.js", "worktree-claims.js", "worktree-options.js",
    "settings.js", "token-file.js", "notify-config.js",
    "worktree/busy.js", "worktree/command.js",
    "usage/limits.js", "usage/read.js", "usage/pause/dispatch-mode.js",
    "usage/pause/controller.js", "usage/pause/actions.js", "usage/pause/schedulers.js", "usage/held-launches.js",
    "watch-stream.js",
    "cli/launch-check.js", "cli/launch-dry-run.js", "cli/next-workspace.js",
  ].map((m) => `lib/${m}`);

  it("moved modules live only at their new paths (none at their old paths)", () => {
    const back = OLD_PATHS.filter((rel) => existsSync(path.join(root, rel)));
    assert.deepEqual(back, []);
  });

  /** Every .js file under lib, as repo-relative paths. */
  const libFiles = () => {
    const files = [];
    const walk = (dir) => {
      for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (e.name.endsWith(".js")) files.push(rel);
      }
    };
    walk("lib");
    return files;
  };

  it("the wake statuses and the run-status helpers are exported only from lib/wake/statuses.js and lib/wake/run-status.js (no re-exports elsewhere)", () => {
    const homes = ["lib/wake/statuses.js", "lib/wake/run-status.js"];
    const exportedNames = (rel) => [...read(rel).matchAll(/^export\s+(?:const|function)\s+(\w+)/gm)].map((m) => m[1]);
    const statusNames = exportedNames("lib/wake/statuses.js");
    const runNames = exportedNames("lib/wake/run-status.js");
    for (const n of ["LIMIT_STATUS", "PAUSED_STATUS", "wakeReason"]) assert.ok(statusNames.includes(n), n);
    for (const n of ["TERMINAL_RUN_STATUSES", "isLimitStopped", "runLimitStop"]) assert.ok(runNames.includes(n), n);
    // A name lives in one of the two files, never both, and the leaf does not import the kinds.
    for (const n of runNames) assert.ok(!statusNames.includes(n), n);
    assert.ok(!/^import\s/m.test(read("lib/wake/run-status.js")), "lib/wake/run-status.js is a leaf: no imports");
    const names = [...statusNames, ...runNames];
    for (const rel of libFiles().filter((f) => !homes.includes(f))) {
      const src = read(rel);
      const exported = [
        ...[...src.matchAll(/^export\s+(?:async\s+)?(?:const|let|function)\s+(\w+)/gm)].map((m) => m[1]),
        ...[...src.matchAll(/^export\s*\{([^}]*)\}/gm)].flatMap((m) => m[1].split(",").map((x) => x.trim().split(/\s+as\s+/).pop())),
      ];
      for (const n of names) assert.ok(!exported.includes(n), `${rel} exports ${n}`);
    }
  });
  /** Exported functions that take a T3 token first, from every module in lib, plus T3-specific reads. */
  const t3Functions = () => {
    const names = new Set(["readUsageFromCaches", "readUsageAccounts", "runWorktreeCommand", "buildReadView", "resolveBusyWorktreePaths"]);
    const walk = (dir) => {
      for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (e.name.endsWith(".js")) for (const m of read(rel).matchAll(/export\s+(?:async\s+)?function\s+(\w+)\s*\(\s*token\b/g)) names.add(m[1]);
      }
    };
    walk("lib");
    return names;
  };

  it("finds the T3 functions it guards against", () => {
    const names = t3Functions();
    for (const n of ["getShellSnapshot", "getThreadSnapshot", "orchestrationRpc", "sendThreadFollowUp", "forkThread", "setLimitAutoResume", "addProject"]) {
      assert.ok(names.has(n), n);
    }
  });

  /** The CLI (bin and every file under lib/cli) and the watcher. */
  const commandFiles = () => {
    const files = ["bin/grokbot-dispatcher.mjs", "lib/watcher/runtime.js", "lib/watcher/lane.js", "lib/watcher/supervisor.js", "lib/watcher/logger.js"];
    const walk = (dir) => {
      for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (e.name.endsWith(".js")) files.push(rel);
      }
    };
    walk("lib/cli");
    return files;
  };
  /** The modules that open the worker for the CLI and the watcher (the check that the import parser sees it). */
  const OPENS_WORKER = ["lib/watcher/runtime.js", "lib/cli/helpers.js", "lib/cli/commands/notify.js"];

  it("covers every command module", () => {
    const files = commandFiles();
    for (const rel of ["lib/cli/commands/launch.js", "lib/cli/commands/send.js", "lib/cli/commands/index.js", ...OPENS_WORKER]) {
      assert.ok(files.includes(rel), rel);
    }
  });

  /** The CLI and the watcher take nothing from lib/backend/t3/ directly. */
  const T3_ALLOWED = {};

  for (const rel of commandFiles()) {
    it(`${rel} takes from lib/backend/t3 only what is allowed`, () => {
      for (const { from, names } of importsOf(rel)) {
        if (!from.startsWith("lib/backend/t3/")) continue;
        const allowed = T3_ALLOWED[from] ?? [];
        for (const n of names) assert.ok(allowed.includes(n), `${rel} imports ${n} from ${from}`);
        assert.ok(names.length > 0, `${rel} imports all of ${from}`);
      }
    });
  }

  it("the CLI and the watcher name what they take from a module they load when they run", () => {
    // Taken whole, a module's functions are called by a name the checks below never see. The command table alone
    // loads modules whole: each command's, to call its run().
    const whole = commandFiles()
      .filter((rel) => rel !== "lib/cli/commands/index.js")
      .flatMap((rel) => dynamicImportsIn(read(rel), rel).filter((i) => !i.names.length).map((i) => `${rel} loads ${i.from}`));
    assert.deepEqual(whole, []);
    assert.ok(dynamicImportsIn(read("lib/cli/commands/watch.js"), "lib/cli/commands/watch.js").some((i) => i.names.includes("runWatcher")), "the scan sees watch's own");
  });

  for (const rel of commandFiles()) {
    it(`${rel} imports no T3 module and no T3 function`, () => {
      const imports = importsOf(rel);
      if (OPENS_WORKER.includes(rel)) {
        assert.ok(imports.some((i) => i.from === "lib/backend/index.js" && i.names.includes("openWorker")), "uses the worker");
      }
      const banned = t3Functions();
      for (const { from, names } of imports) {
        assert.ok(!isT3(from), `${rel} imports ${from}`);
        for (const n of names) assert.ok(!banned.has(n), `${rel} imports ${n} from ${from}`);
      }
    });
  }

  it("nothing below the CLI imports it (env and redaction live in lib/env.js and lib/redact.js)", () => {
    for (const rel of libFiles().filter((f) => !f.startsWith("lib/cli/"))) {
      for (const { from } of importsOf(rel)) assert.ok(!from.startsWith("lib/cli/"), `${rel} imports ${from}`);
    }
  });

  /**
   * Backend-neutral modules besides the CLI and the watcher process: the setup page, the webhook config, the wake,
   * usage, the watcher core and its poll loop, and the pieces every CLI backend shares (lib/sessions/, the session registry).
   */
  const neutralFiles = () =>
    libFiles().filter(
      (f) =>
        ["lib/setup-ui/", "lib/wake/", "lib/usage/", "lib/watcher/core/", "lib/sessions/"].some((d) => f.startsWith(d)) ||
        ["lib/state/notify-config.js", "lib/state/session-registry.js", "lib/watcher/poll-loop.js"].includes(f),
    );

  it("scans the neutral modules", () => {
    const files = neutralFiles();
    for (const rel of ["lib/setup-ui/server.js", "lib/setup-ui/actions.js", "lib/state/notify-config.js", "lib/wake/result.js", "lib/wake/usage.js", "lib/watcher/core/pause/controller.js", "lib/watcher/core/pause/actions.js", "lib/watcher/core/index.js", "lib/watcher/poll-loop.js", "lib/sessions/session-feed.js", "lib/sessions/hook-events.js", "lib/state/session-registry.js"]) {
      assert.ok(files.includes(rel), rel);
    }
  });

  for (const rel of neutralFiles()) {
    it(`${rel} takes nothing of T3's`, () => {
      const banned = t3Functions();
      for (const { from, names } of importsOf(rel)) {
        assert.ok(!isT3(from), `${rel} imports ${from}`);
        for (const n of names) assert.ok(!banned.has(n), `${rel} imports ${n} from ${from}`);
      }
    });
  }

  const loadsOf = (rel) => loadsIn(read(rel), rel);
  /** Every .js and .mjs file under bin, lib and scripts, as repo-relative paths. */
  const codeFiles = () => {
    const files = [];
    const walk = (dir) => {
      for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (/\.m?js$/.test(e.name)) files.push(rel);
      }
    };
    for (const dir of ["bin", "lib", "scripts"]) walk(dir);
    return files;
  };
  /** Where the built-in backends are described: the one module outside lib/backend/t3/ that loads the t3 backend. */
  const REGISTERS_BACKENDS = "lib/backend/builtins.js";

  it("sees every way a module loads another", () => {
    const src = [
      'import { a } from "../backend/t3/a.js";',
      'export { b } from "../backend/t3/b.js";',
      'export * from "../backend/t3/c.js";',
      'import "../backend/t3/d.js";',
      'const e = await import("../backend/t3/e.js");',
      "import f from '../backend/t3/f.js';",
      'import { g } from "node:fs";',
      'const h = await import(/* lazily */ "../backend/t3/h.js");',
      "const i = await import(`../backend/t3/i.js`);",
      'const url = "http://127.0.0.1/"; const j = await import("../backend/t3/j.js");',
      '// import "../backend/t3/commented.js";',
      '/* export * from "../backend/t3/commented.js"; */',
    ].join("\n");
    const loads = loadsIn(src, "lib/x/y.js");
    assert.deepEqual(loads, ["a", "b", "c", "d", "e", "f", "h", "i", "j"].map((n) => `lib/backend/t3/${n}.js`));
    assert.ok(loadsOf(REGISTERS_BACKENDS).includes("lib/backend/t3/backend.js"), "the scan sees the registration");
  });

  it("nothing outside lib/backend/t3/ loads the t3 backend, except where backends are registered", () => {
    const files = codeFiles();
    for (const rel of ["bin/grokbot-dispatcher.mjs", "lib/setup-ui/actions.js", "lib/wake/usage.js", "lib/watcher/core/pause/actions.js", REGISTERS_BACKENDS]) {
      assert.ok(files.includes(rel), rel);
    }
    const leaks = files
      .filter((rel) => !rel.startsWith("lib/backend/t3/") && rel !== REGISTERS_BACKENDS)
      .flatMap((rel) => loadsOf(rel).filter(isT3).map((from) => `${rel} loads ${from}`));
    assert.deepEqual(leaks, []);
  });

  it("an update anywhere in lib replaces a running watcher (its code stamp covers the nested module folders)", () => {
    const nested = [["lib", "backend"], ["lib", "backend", "t3"], ["lib", "cli"], ["lib", "wake"], ["lib", "usage", "pause"], ["lib", "worktree", "jobs"]];
    for (const dir of nested) {
      assert.ok(codeDirs().some((d) => path.resolve(d) === path.join(root, ...dir)), dir.join("/"));
    }
  });
});
