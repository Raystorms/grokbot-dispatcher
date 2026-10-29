// Over 400 lines: the setup page's tabs end to end, from GET /api/threads (search, filters, counts, live state, its
// cache) to the page's own script (its pieces, and the whole of it booted against a small fake DOM).
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createSetupServer } from "../lib/setup-ui/server.js";
import { createSetupActions, LIVE_READ_WAIT_MS, LIVE_TTL_MS, MAX_THREADS } from "../lib/setup-ui/actions.js";
import { copyFromButton, copyText, PAGE_JS, prLinks, relativeTime, rowHtml, shortId, statusInfo, threadsUrl } from "../lib/setup-ui/page-client.js";
import { setBotNotifyConfig } from "../lib/state/notify-config.js";
import { setBotName } from "../lib/state/bots.js";
import { settleThreads, upsertThread } from "../lib/state/thread-store.js";
import { updateTakeover } from "../lib/state/takeover-store.js";
import { cookiesFrom, fakeClock, makeKey, WEBHOOK_URL } from "./setup-ui-helpers.js";
import { BOT_ID, CLAUDE_SESSION_UUID, OTHER_BOT_ID, THREAD_ID, THREAD_UUID, codexUuid } from "./fixtures.js";

const CLAUDE_THREAD = `claude-${CLAUDE_SESSION_UUID}`;
const CODEX_THREAD = `codex-${codexUuid(1)}`;
const OLD_CODEX_THREAD = `codex-${codexUuid(2)}`;

/** A live read (lib/sessions/overview.js readLiveThreads' shape) for the given threads, per backend. */
function liveRead(threads, open = {}) {
  return { live: new Map(threads.map((t) => [t.id, t])), open: new Map(Object.entries(open)), warnings: [] };
}

/**
 * Four threads on three backends and two bots (one of them Settled), the bots' names and a webhook with a key, and a
 * live read that says each one's state; `calls` counts the live reads.
 */
function seed(dir) {
  const deps = { dir, configFile: path.join(dir, "notify.json"), takeoverFile: path.join(dir, "takeover.json"), secureSecretFile: () => {} };
  upsertThread({ bot: BOT_ID, threadId: THREAD_ID, backend: "t3", title: "CoreBot · Fix the login flow", branch: "corebot/login", worktreePath: "/Users/me/dev/app-wt-CoreBot-1", createdAt: "2026-10-20T08:00:00.000Z" }, deps);
  upsertThread({ bot: BOT_ID, threadId: CLAUDE_THREAD, backend: "claude", title: "CoreBot · Review the parser", branch: "corebot/parser", createdAt: "2026-10-21T08:00:00.000Z" }, deps);
  upsertThread({ bot: OTHER_BOT_ID, threadId: CODEX_THREAD, backend: "codex", title: "KitBot · Logging cleanup", prUrls: ["https://github.com/owner/repo/pull/17"], createdAt: "2026-10-22T08:00:00.000Z" }, deps);
  upsertThread({ bot: OTHER_BOT_ID, threadId: OLD_CODEX_THREAD, backend: "codex", title: "KitBot · Old docs pass", prUrls: ["https://github.com/owner/repo/pull/9"], createdAt: "2026-10-01T08:00:00.000Z" }, deps);
  settleThreads([{ threadId: OLD_CODEX_THREAD, settledAt: "2026-10-02T08:00:00.000Z" }], deps);
  setBotName(BOT_ID, "CoreBot", { botsFile: path.join(dir, "bots.json") });
  setBotName(OTHER_BOT_ID, "KitBot", { botsFile: path.join(dir, "bots.json") });
  const key = makeKey();
  setBotNotifyConfig(BOT_ID, { url: WEBHOOK_URL, key }, deps);
  const calls = [];
  deps.readLiveThreads = async (names) => {
    calls.push([...names].sort());
    const all = {
      t3: liveRead([{ id: THREAD_ID, status: "running", activeRunId: "run-1", updatedAt: "2026-10-29T10:00:00.000Z" }]),
      claude: liveRead([{ id: CLAUDE_THREAD, status: "completed", latestRunId: "run-2", updatedAt: "2026-10-29T09:00:00.000Z" }], { [CLAUDE_THREAD]: { open: "claude attach 1", appLink: null } }),
      codex: liveRead(
        [
          { id: CODEX_THREAD, status: "failed", lastErrorClass: "usage_limit", latestRunId: "run-3", updatedAt: "2026-10-29T11:00:00.000Z" },
          { id: OLD_CODEX_THREAD, status: "completed", latestRunId: "run-4", updatedAt: "2026-10-02T07:00:00.000Z" },
        ],
        { [CODEX_THREAD]: { open: null, appLink: `codex://threads/${codexUuid(1)}` } },
      ),
    };
    return new Map(names.map((n) => [n, all[n] ?? { live: null, open: null, warnings: [`no ${n}`] }]));
  };
  return { deps, key, calls };
}

describe("GET /api/threads: the Active Sessions and Settled Sessions tabs", () => {
  let dir;
  let srv;
  let base;
  let cookie;
  let seeded;
  let clock;

  async function start({ bot = null } = {}) {
    seeded = seed(dir);
    clock = fakeClock(Date.parse("2026-10-30T09:00:00Z"));
    const actions = createSetupActions({ bot }, { ...seeded.deps, now: clock.now });
    srv = createSetupServer({ bot, mode: bot ? "setup" : "status", actions }, { now: clock.now, timers: clock.timers });
    const info = await srv.start();
    base = `http://127.0.0.1:${info.port}`;
    cookie = cookiesFrom(await fetch(info.url, { redirect: "manual" })).join("; ");
  }

  const get = async (query) => {
    const res = await fetch(`${base}/api/threads${query}`, { headers: { Cookie: cookie } });
    return { status: res.status, text: await res.text() };
  };
  const ids = async (query) => JSON.parse((await get(query)).text).threads.map((t) => t.threadId);

  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "gd-page-threads-")); });
  afterEach(async () => {
    await srv?.close("test-end");
    srv = null;
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists every bot's threads on every backend with their live state, most recent activity first, and both counts", async () => {
    await start();
    const out = JSON.parse((await get("?state=active")).text);
    assert.equal(out.ok, true);
    assert.deepEqual(out.counts, { active: 3, settled: 1 });
    assert.equal(out.total, 3);
    assert.deepEqual(
      out.threads.map((t) => [t.threadId, t.botName, t.backend, t.status, t.runStatus]),
      [
        [CODEX_THREAD, "KitBot", "codex", "idle", "limit"],
        [THREAD_ID, "CoreBot", "t3", "running", null],
        [CLAUDE_THREAD, "CoreBot", "claude", "idle", "completed"],
      ],
    );
    const codex = out.threads[0];
    assert.equal(codex.appLink, `codex://threads/${codexUuid(1)}`, "Open in app is kept");
    assert.deepEqual(codex.prUrls, ["https://github.com/owner/repo/pull/17"]);
    assert.equal(codex.lastActivityAt, "2026-10-29T11:00:00.000Z");
    assert.equal(out.threads[2].open, "claude attach 1");
    assert.equal(out.threads[1].worktreePath, "/Users/me/dev/app-wt-CoreBot-1");
    assert.deepEqual(out.facets.backends, ["claude", "codex", "t3"]);
    assert.deepEqual(out.facets.bots.map((b) => b.botName), ["CoreBot", "KitBot"]);

    const settled = JSON.parse((await get("?state=settled")).text);
    assert.deepEqual(settled.threads.map((t) => [t.threadId, t.state, t.runStatus]), [[OLD_CODEX_THREAD, "settled", "completed"]]);
    assert.equal(settled.threads[0].settledAt, "2026-10-02T08:00:00.000Z");
  });

  it("one search box finds a thread by title, thread ID (or its start), branch, PR number or link, and bot name; every word must match", async () => {
    await start();
    assert.deepEqual(await ids("?state=active&q=login"), [THREAD_ID]);
    assert.deepEqual(await ids("?state=active&q=LOGIN%20flow"), [THREAD_ID], "any case, every word");
    assert.deepEqual(await ids("?state=active&q=login%20parser"), [], "a word nothing has: no match");
    assert.deepEqual(await ids(`?state=active&q=${THREAD_UUID.slice(0, 8)}`), [THREAD_ID], "the start of a T3 thread's own id");
    assert.deepEqual(await ids(`?state=active&q=${encodeURIComponent(THREAD_ID)}`), [THREAD_ID], "the whole id");
    assert.deepEqual(await ids("?state=active&q=corebot%2Fparser"), [CLAUDE_THREAD], "a branch");
    assert.deepEqual(await ids("?state=active&q=%2317"), [CODEX_THREAD], "#17 is PR 17");
    assert.deepEqual(await ids("?state=active&q=pull%2F17"), [CODEX_THREAD], "part of the PR link");
    assert.deepEqual(await ids("?state=active&q=kitbot"), [CODEX_THREAD], "the bot's display name");
    assert.deepEqual(await ids("?state=active&q=codex"), [CODEX_THREAD], "the backend");
    const searched = JSON.parse((await get("?state=active&q=%239")).text);
    assert.deepEqual(searched.threads, [], "PR 9's thread is Settled");
    assert.deepEqual(searched.counts, { active: 0, settled: 1 }, "the counts follow the search, so the other tab says it has a match");
  });

  it("filters by bot and backend, alone or with the search", async () => {
    await start();
    assert.deepEqual(await ids(`?state=active&bot=${BOT_ID}`), [THREAD_ID, CLAUDE_THREAD]);
    assert.deepEqual(await ids("?state=active&backend=claude"), [CLAUDE_THREAD]);
    assert.deepEqual(await ids(`?state=active&bot=${BOT_ID}&q=parser`), [CLAUDE_THREAD]);
    const kit = JSON.parse((await get(`?state=active&bot=${OTHER_BOT_ID}`)).text);
    assert.deepEqual(kit.counts, { active: 1, settled: 1 });
    assert.deepEqual(kit.facets.bots.map((b) => b.botName), ["CoreBot", "KitBot"], "the bot filter doesn't narrow its own choices");
    assert.deepEqual(kit.facets.backends, ["claude", "codex", "t3"], "nor the backend choices");
  });

  it("limit keeps the most recent; total and counts stay whole; the server never sends more than MAX_THREADS", async () => {
    await start();
    const out = JSON.parse((await get("?state=active&limit=1")).text);
    assert.deepEqual(out.threads.map((t) => t.threadId), [CODEX_THREAD]);
    assert.equal(out.total, 3);
    assert.deepEqual(out.counts, { active: 3, settled: 1 });
    assert.equal((await get("?limit=0")).status, 400);
    assert.ok(MAX_THREADS >= 200, "the page asks for 200");
  });

  it("asks each backend once per LIVE_TTL_MS however often the search changes, and only the backends it lists", async () => {
    await start();
    await get("?state=active");
    await get("?state=active&q=log");
    await get("?state=active&q=login");
    assert.deepEqual(seeded.calls.map((c) => c.join()).sort(), ["claude", "codex", "t3"], "each backend read once, on its own; typing doesn't reach a backend each time");
    clock.advance(LIVE_TTL_MS);
    await get("?state=active&backend=t3");
    assert.deepEqual(seeded.calls.slice(3), [["t3"]], "after the TTL, only what the list shows is read again");
  });

  it("a thread the user holds shows taken-over; a backend that can't be read leaves its threads unknown and says so", async () => {
    await start();
    updateTakeover(THREAD_ID, () => ({ state: "taken-over", at: "2026-10-29T12:00:00.000Z" }), seeded.deps);
    const out = JSON.parse((await get("?state=active&backend=t3")).text);
    assert.equal(out.threads[0].status, "taken-over");
    await srv.close("test-end");

    // A live read that fails as a whole: every row is still listed, unknown, with the reason as a warning.
    const failing = seed(mkdtempSync(path.join(tmpdir(), "gd-page-threads-")));
    const actions = createSetupActions({}, { ...failing.deps, readLiveThreads: async () => { throw new Error("daemon gone token=abc123secret"); } });
    const listed = await actions.listThreads({ state: "active" });
    assert.deepEqual(listed.threads.map((t) => t.status), ["unknown", "unknown", "unknown"]);
    assert.equal(listed.warnings.length, 1);
    assert.ok(!listed.warnings[0].includes("abc123secret"), "the warning is redacted");
    rmSync(failing.deps.dir, { recursive: true, force: true });
  });

  it("never carries a webhook key or URL, and needs the page's session", async () => {
    await start();
    const { text } = await get("?state=active");
    assert.ok(!text.includes(seeded.key.split(" ")[1]), "no key");
    assert.ok(!text.includes("hooks.example.com"), "no webhook URL");
    assert.equal((await fetch(`${base}/api/threads?state=active`)).status, 403);
    assert.equal((await fetch(`${base}/api/threads?state=active`, { headers: { Cookie: "gd_session_1=x" } })).status, 403);
  });

  it("finds a row by what it shows: a title or branch its backend has newer than the store's", async () => {
    await start();
    const read = seeded.deps.readLiveThreads;
    // The actions were made with the seed's live read; a fresh set reads this one, where the app renamed the thread.
    const actions = createSetupActions({}, {
      ...seeded.deps,
      readLiveThreads: async (names) => {
        const out = await read(names);
        out.get("t3")?.live.set(THREAD_ID, { id: THREAD_ID, title: "Renamed in the app", branch: "corebot/renamed", status: "idle" });
        return out;
      },
    });
    const found = await actions.listThreads({ state: "active", q: "renamed app" });
    assert.deepEqual(found.threads.map((t) => [t.threadId, t.title]), [[THREAD_ID, "Renamed in the app"]]);
    assert.deepEqual((await actions.listThreads({ state: "active", q: "corebot/renamed" })).threads.map((t) => t.threadId), [THREAD_ID]);
    assert.deepEqual((await actions.listThreads({ state: "active", q: "login flow" })).threads.map((t) => t.threadId), [THREAD_ID], "the stored title still finds it");
  });

  it("a live read slower than LIVE_TTL_MS is shared, not started again by every request meanwhile", async () => {
    seeded = seed(dir);
    clock = fakeClock(Date.parse("2026-10-30T09:00:00Z"));
    let release;
    const gate = new Promise((r) => (release = r));
    const calls = [];
    const actions = createSetupActions({}, {
      ...seeded.deps,
      now: clock.now,
      readLiveThreads: async (names) => {
        calls.push(...names);
        await gate;
        return new Map();
      },
    });
    const first = actions.listThreads({ state: "active" });
    clock.advance(LIVE_TTL_MS * 3);
    const second = actions.listThreads({ state: "active", q: "login" });
    clock.advance(LIVE_TTL_MS * 3);
    const third = actions.listThreads({ state: "settled" });
    release();
    await Promise.all([first, second, third]);
    assert.deepEqual(calls.sort(), ["claude", "codex", "t3"], "one read per backend while it was on its way");
    await actions.listThreads({ state: "active" });
    assert.equal(calls.length, 3, "fresh for LIVE_TTL_MS from when it finished");
    clock.advance(LIVE_TTL_MS);
    await actions.listThreads({ state: "active" });
    assert.equal(calls.length, 6, "read again once that has passed");
  });

  it("a backend that doesn't answer holds up neither the list nor the other backends, and isn't asked again meanwhile", async () => {
    seeded = seed(dir);
    clock = fakeClock(Date.parse("2026-10-30T09:00:00Z"));
    const read = seeded.deps.readLiveThreads;
    let t3Hangs = false;
    const t3Calls = [];
    const actions = createSetupActions({}, {
      ...seeded.deps,
      now: clock.now,
      liveReadWaitMs: 30,
      readLiveThreads: (names) => {
        if (names.includes("t3")) t3Calls.push(t3Hangs);
        return t3Hangs && names.includes("t3") ? new Promise(() => {}) : read(names);
      },
    });
    const byId = (out) => Object.fromEntries(out.threads.map((t) => [t.threadId, t.status]));
    assert.equal(byId(await actions.listThreads({ state: "active" }))[THREAD_ID], "running");

    // t3 stops answering: the list still comes, with t3's last known state and a warning; the others are read fresh.
    t3Hangs = true;
    clock.advance(LIVE_TTL_MS);
    const late = await actions.listThreads({ state: "active" });
    assert.deepEqual(byId(late), { [CODEX_THREAD]: "idle", [THREAD_ID]: "running", [CLAUDE_THREAD]: "idle" });
    assert.deepEqual(late.warnings, ['The "t3" backend didn\'t answer within 0.03 s: its threads show their last known state']);
    await actions.listThreads({ state: "active", q: "login" });
    assert.deepEqual(t3Calls, [false, true], "the hung read is shared, not started again");

    // A backend that never answered at all: its threads show unknown.
    const fresh = createSetupActions({}, { ...seeded.deps, liveReadWaitMs: 30, readLiveThreads: (names) => (names.includes("t3") ? new Promise(() => {}) : read(names)) });
    const none = await fresh.listThreads({ state: "active", backend: "t3" });
    assert.deepEqual(byId(none), { [THREAD_ID]: "unknown" });
    assert.match(none.warnings[0], /its threads show as unknown/);
    assert.ok(LIVE_READ_WAIT_MS >= 1000, "the real wait is long enough for a busy backend");
  });

  it("a bot's own setup page lists only that bot's threads, whatever bot it asks for", async () => {
    await start({ bot: OTHER_BOT_ID });
    assert.deepEqual(await ids(`?state=active&bot=${BOT_ID}`), [CODEX_THREAD]);
    assert.deepEqual(JSON.parse((await get("?state=active")).text).facets.bots.map((b) => b.bot), [OTHER_BOT_ID]);
  });
});

describe("the page's script: its pieces", () => {
  it("builds the threads request from the tab, the search and the filters", () => {
    assert.equal(threadsUrl("active", {}, 200), "/api/threads?state=active&limit=200");
    assert.equal(threadsUrl("settled", { q: "  fix  #17 ", bot: BOT_ID, backend: "codex" }, 200), `/api/threads?state=settled&q=fix%20%20%2317&bot=${BOT_ID}&backend=codex&limit=200`);
  });

  it("names a row's status: the user, a run and a question first, then Settled, then how the last run ended", () => {
    assert.deepEqual(statusInfo({ status: "taken-over", state: "settled" }), { label: "taken over", tone: "held" });
    assert.deepEqual(statusInfo({ status: "running", state: "settled" }), { label: "running", tone: "run" });
    assert.deepEqual(statusInfo({ status: "waiting", state: "active" }), { label: "waiting", tone: "wait" });
    assert.deepEqual(statusInfo({ status: "idle", runStatus: "completed", state: "settled" }), { label: "settled", tone: "settled" });
    assert.deepEqual(statusInfo({ status: "idle", runStatus: "completed", state: "active" }), { label: "completed", tone: "done" });
    assert.deepEqual(statusInfo({ status: "idle", runStatus: "limit", state: "active" }), { label: "usage limit", tone: "limit" });
    assert.deepEqual(statusInfo({ status: "idle", runStatus: "failed", state: "active" }), { label: "failed", tone: "fail" });
    assert.deepEqual(statusInfo({ status: "idle", runStatus: null, state: "active" }), { label: "idle", tone: "idle" });
    assert.deepEqual(statusInfo({ status: "unknown", state: "active" }), { label: "unknown", tone: "unknown" });
  });

  it("links only https PRs, labelled by number", () => {
    assert.deepEqual(prLinks(["https://github.com/owner/repo/pull/17", "javascript:alert(1)", "http://x.example.com/pull/2", "https://example.com/review", 5]), [
      { href: "https://github.com/owner/repo/pull/17", label: "#17" },
      { href: "https://example.com/review", label: "PR" },
    ]);
  });

  it("shortens ids and times for a row", () => {
    assert.equal(shortId(THREAD_ID), `${THREAD_UUID.slice(0, 8)}…`);
    assert.equal(shortId("th_1"), "th_1");
    assert.equal(shortId(CODEX_THREAD), `codex-${codexUuid(1).slice(0, 8)}…`, "a backend's prefix is kept");
    const now = Date.parse("2026-10-30T09:00:00Z");
    assert.equal(relativeTime("2026-10-30T08:59:50Z", now), "just now");
    assert.equal(relativeTime("2026-10-30T08:55:00Z", now), "5 min ago");
    assert.equal(relativeTime("2026-10-30T06:00:00Z", now), "3 h ago");
    assert.equal(relativeTime("2026-10-28T09:00:00Z", now), "2 d ago");
    assert.equal(relativeTime("2026-01-02T09:00:00Z", now), "2026-01-02");
    assert.equal(relativeTime(null, now), "");
  });

  it("a row escapes what it shows, and its Copy thread ID button carries the exact id", () => {
    const row = {
      threadId: THREAD_ID,
      state: "active",
      bot: BOT_ID,
      botName: "Core<Bot>",
      backend: "t3",
      title: '<img src=x onerror="1">',
      status: "running",
      branch: "corebot/login",
      worktreePath: "/Users/me/dev/app",
      prUrls: ["https://github.com/owner/repo/pull/17"],
      open: "claude attach 1",
      appLink: "codex://threads/x",
      lastActivityAt: "2026-10-30T08:55:00Z",
    };
    const html = rowHtml(row, Date.parse("2026-10-30T09:00:00Z"));
    assert.ok(!html.includes("<img"), "the title is escaped");
    assert.ok(html.includes("Core&lt;Bot&gt;"));
    const copies = [...html.matchAll(/data-copy="([^"]*)"[^>]*aria-label="([^"]*)"/g)].map((m) => [m[1], m[2].split(" of ")[0].split(" the command")[0]]);
    assert.deepEqual(copies, [[THREAD_ID, "Copy thread ID"], ["claude attach 1", "Copy"]]);
    assert.match(html, /data-tip="Copy thread ID"/, "a tooltip");
    assert.match(html, /<a class="app-link" href="codex:\/\/threads\/x"/, "Open in app");
    assert.match(html, /href="https:\/\/github.com\/owner\/repo\/pull\/17" target="_blank" rel="noopener noreferrer"[^>]*>#17</);
    assert.match(html, />5 min ago</);
    assert.match(html, />running</);
  });
});

/** A clipboard env: `clipboard` "ok", "refuse" or "none"; `exec` what execCommand("copy") returns. */
function copyEnv({ clipboard = "ok", exec = true } = {}) {
  const written = [];
  const execs = [];
  const prompts = [];
  const timers = [];
  const focus = { focused: 0, focus() { this.focused++; } };
  const body = { children: [], appendChild(el) { this.children.push(el); el.parentNode = body; }, removeChild(el) { this.children.splice(this.children.indexOf(el), 1); el.parentNode = null; } };
  const document = {
    body,
    activeElement: focus,
    createElement: () => ({ setAttribute() {}, select() {}, value: "" }),
    execCommand: (cmd) => {
      execs.push([cmd, body.children[0]?.value]);
      if (exec === "throw") throw new Error("no");
      return exec;
    },
    getElementById: (id) => (id === "announcer" ? announcer : null),
  };
  const announcer = { textContent: "" };
  const navigator = clipboard === "none" ? {} : { clipboard: { writeText: async (t) => { if (clipboard === "refuse") throw new Error("denied"); written.push(t); } } };
  return {
    env: { document, navigator, window: { prompt: (msg, text) => prompts.push(text) }, setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearTimeout() {} },
    written, execs, prompts, timers, body, focus, announcer,
  };
}

/** A button as the copy code uses it. */
function fakeButton(text, tip = "Copy thread ID") {
  const attrs = { "data-copy": text, "data-tip": tip };
  const classes = new Set();
  return {
    attrs,
    classes,
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    setAttribute: (k, v) => { attrs[k] = String(v); },
    classList: { add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)) },
  };
}

describe("the page's script: copying a thread ID", () => {
  it("uses navigator.clipboard where the page has it", async () => {
    const t = copyEnv();
    assert.equal(await copyText(THREAD_ID, t.env), true);
    assert.deepEqual(t.written, [THREAD_ID]);
    assert.deepEqual(t.execs, []);
  });

  it("falls back to a hidden text area and execCommand when the clipboard API is missing or refuses, then puts focus back", async () => {
    for (const clipboard of ["none", "refuse"]) {
      const t = copyEnv({ clipboard });
      assert.equal(await copyText(THREAD_ID, t.env), true, clipboard);
      assert.deepEqual(t.execs, [["copy", THREAD_ID]], "the exact id was in the text area when it copied");
      assert.deepEqual(t.body.children, [], "the text area is removed");
      assert.equal(t.focus.focused, 1, "focus goes back to the button");
    }
  });

  it("says false when nothing could copy", async () => {
    assert.equal(await copyText("x", copyEnv({ clipboard: "none", exec: false }).env), false);
    assert.equal(await copyText("x", copyEnv({ clipboard: "refuse", exec: "throw" }).env), false);
  });

  it("the button shows Copied, tells a screen reader, and goes back after a moment", async () => {
    const t = copyEnv();
    const btn = fakeButton(THREAD_ID);
    assert.equal(await copyFromButton(btn, t.env), true);
    assert.deepEqual(t.written, [THREAD_ID]);
    assert.equal(btn.attrs["data-tip"], "Copied");
    assert.ok(btn.classes.has("is-copied"));
    assert.equal(t.announcer.textContent, "Thread ID copied");
    assert.equal(t.timers.length, 1);
    t.timers[0].fn();
    assert.equal(btn.attrs["data-tip"], "Copy thread ID");
    assert.ok(!btn.classes.has("is-copied"));
    assert.deepEqual(t.prompts, []);
  });

  it("a copy that fails says so, never Copied, and offers the id to copy by hand", async () => {
    const t = copyEnv({ clipboard: "refuse", exec: false });
    const btn = fakeButton(THREAD_ID);
    assert.equal(await copyFromButton(btn, t.env), false);
    assert.equal(btn.attrs["data-tip"], "Copy failed");
    assert.ok(btn.classes.has("is-failed") && !btn.classes.has("is-copied"));
    assert.equal(t.announcer.textContent, "Copy failed");
    assert.deepEqual(t.prompts, [THREAD_ID]);
  });
});

/**
 * Just enough DOM to run the page's whole script: elements by id that keep their text, attributes, classes and
 * listeners; fetch answered by `answer(url)`; timers that run on `tick()`.
 */
function fakePage({ mode = "status", answer }) {
  const elements = new Map();
  const timers = [];
  const intervals = [];
  const fetched = [];
  const written = [];
  const doc = {
    cookie: "gd_csrf_1=tok",
    hidden: false,
    activeElement: null,
    title: "",
    listeners: {},
    documentElement: { getAttribute: (k) => ({ "data-mode": mode, "data-csrf": "gd_csrf_1" })[k] ?? null },
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, element(id));
      return elements.get(id);
    },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    createElement: () => element("tmp"),
    body: { appendChild() {}, removeChild() {} },
    execCommand: () => false,
  };
  function element(id) {
    const attrs = {};
    const classes = new Set();
    const handlers = {};
    const el = {
      id,
      hidden: false,
      textContent: "",
      innerHTML: "",
      value: "",
      checked: false,
      disabled: false,
      tabIndex: 0,
      className: "",
      attrs,
      classes,
      handlers,
      classList: { add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)) },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      addEventListener: (type, fn) => { (handlers[type] ??= []).push(fn); },
      fire: (type, ev = {}) => { for (const fn of handlers[type] ?? []) fn({ preventDefault() {}, target: el, ...ev }); },
      focus: () => { doc.activeElement = el; },
      contains: (x) => x === el,
      querySelector: () => null,
      closest: () => null,
    };
    return el;
  }
  for (const tab of ["active", "settled", "config"]) doc.getElementById(`tab-${tab}`).setAttribute("data-tab", tab);
  const win = {
    location: { hash: "" },
    history: { replaceState: (_s, _t, url) => { win.location.hash = url; } },
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
  };
  const env = {
    window: win,
    document: doc,
    navigator: { clipboard: { writeText: async (t) => { written.push(t); } } },
    fetch: async (url, opts) => {
      fetched.push(url);
      const body = answer(url, opts);
      if (body instanceof Error) throw body;
      return { status: 200, json: async () => body };
    },
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout: (h) => { if (timers[h - 1]) timers[h - 1].fn = null; },
    setInterval: (fn) => (intervals.push(fn), intervals.length),
    now: () => Date.parse("2026-10-30T09:00:00Z"),
  };
  const flush = () => new Promise((r) => setImmediate(r));
  return {
    env,
    el: (id) => doc.getElementById(id),
    fetched,
    written,
    timers,
    poll() { for (const fn of intervals) fn(); },
    async settle() { for (let i = 0; i < 5; i++) await flush(); },
    tick() { for (const t of timers.splice(0)) t.fn?.(); },
  };
}

/** The page's script run as the browser runs it, in its own context with the fake page's globals. */
function runPage(page) {
  const { env } = page;
  vm.runInNewContext(PAGE_JS, {
    window: { ...env.window, fetch: env.fetch, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout, setInterval: env.setInterval, addEventListener: env.window.addEventListener.bind(env.window) },
    document: env.document,
    navigator: env.navigator,
    Date: { now: env.now, parse: Date.parse },
    AbortController,
    JSON,
    Promise,
  });
}

describe("the page's script: the whole page against a fake DOM", () => {
  const threadsAnswer = (url) => {
    const q = new URL(url, "http://x").searchParams;
    const row = { threadId: THREAD_ID, state: q.get("state"), bot: BOT_ID, botName: "CoreBot", backend: "t3", title: `Fix ${q.get("q") ?? "all"}`, status: "running", prUrls: [], lastActivityAt: "2026-10-30T08:55:00Z" };
    return { ok: true, threads: [row], total: 1, counts: { active: 4, settled: 7 }, facets: { bots: [{ bot: BOT_ID, botName: "CoreBot" }], backends: ["t3"] } };
  };
  const answer = (url) => (url.startsWith("/api/threads") ? threadsAnswer(url) : { ok: true, status: { watcher: { running: true, trackedThreads: 4 }, backend: { label: "t3", reachable: true }, bots: [], claudeRemoteControl: true } });

  it("opens on Active Sessions with both counts, searches after a pause in typing, and switches tabs", async () => {
    const page = fakePage({ answer });
    runPage(page);
    await page.settle();
    assert.equal(page.fetched[0], "/api/threads?state=active&limit=200");
    assert.equal(page.el("count-active").textContent, "4");
    assert.equal(page.el("count-settled").textContent, "7");
    assert.match(page.el("threads-body").innerHTML, /Fix all/);
    assert.equal(page.el("tab-active").getAttribute("aria-selected"), "true");
    assert.equal(page.el("remote-control-toggle").checked, true, "Config's Remote Control checkbox is filled from /api/status");

    const search = page.el("thread-search");
    const before = page.fetched.length;
    search.value = "lo";
    search.fire("input");
    search.value = "login";
    search.fire("input");
    assert.equal(page.fetched.length, before, "nothing is asked while typing");
    page.tick();
    await page.settle();
    assert.deepEqual(page.fetched.slice(before), ["/api/threads?state=active&q=login&limit=200"], "one request, for what was typed last");
    assert.match(page.el("threads-body").innerHTML, /Fix login/);

    page.el("tab-settled").fire("click");
    await page.settle();
    assert.equal(page.fetched.at(-1), "/api/threads?state=settled&q=login&limit=200", "the search carries over to the other tab");
    assert.equal(page.el("tab-settled").getAttribute("aria-selected"), "true");
    assert.equal(page.el("tab-active").getAttribute("aria-selected"), "false");
    assert.equal(page.env.window.location.hash, "#settled");

    page.el("tab-settled").fire("keydown", { key: "ArrowRight" });
    assert.equal(page.el("panel-config").hidden, false, "arrow keys move between tabs");
    assert.equal(page.el("panel-sessions").hidden, true);
  });

  it("a row's Copy thread ID button copies the exact id and shows Copied", async () => {
    const page = fakePage({ answer });
    runPage(page);
    await page.settle();
    const attrs = { "data-copy": THREAD_ID, "data-tip": "Copy thread ID" };
    const classes = new Set();
    const btn = {
      getAttribute: (k) => attrs[k] ?? null,
      setAttribute: (k, v) => { attrs[k] = v; },
      classList: { add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)) },
    };
    page.el("threads-body").fire("click", { target: { closest: (sel) => (sel === "[data-copy]" ? btn : null) } });
    await page.settle();
    assert.deepEqual(page.written, [THREAD_ID]);
    assert.equal(attrs["data-tip"], "Copied");
    assert.ok(classes.has("is-copied"));
    assert.equal(page.el("announcer").textContent, "Thread ID copied");
  });

  it("a poll's answer doesn't redraw rows the keyboard moved into while it was on its way", async () => {
    let hold = null;
    const page = fakePage({ answer: (url) => (url.startsWith("/api/threads") && hold ? hold : answer(url)) });
    runPage(page);
    await page.settle();
    const rowsBefore = page.el("threads-body").innerHTML;
    let release;
    hold = new Promise((r) => (release = r));
    page.poll();
    await page.settle();
    page.env.document.activeElement = page.el("threads-body");
    release({ ...threadsAnswer("/api/threads?state=active&q=changed"), counts: { active: 5, settled: 7 } });
    await page.settle();
    assert.equal(page.el("threads-body").innerHTML, rowsBefore, "the focused rows stay");
    assert.equal(page.el("count-active").textContent, "5", "the counts still update");
  });

  it("one failed request doesn't close the page; two in a row show the banner, and the next answer takes it away", async () => {
    let down = false;
    const page = fakePage({ answer: (url) => (down ? new TypeError("fetch failed") : answer(url)) });
    page.el("closed-banner").hidden = true;
    runPage(page);
    await page.settle();
    down = true;
    page.el("thread-search").value = "x";
    page.el("thread-search").fire("input");
    page.tick();
    await page.settle();
    assert.equal(page.el("closed-banner").hidden, true, "one blip is not a closed page");
    page.poll();
    await page.settle();
    assert.equal(page.el("closed-banner").hidden, false, "failing again: the page says the server has closed");
    down = false;
    const before = page.fetched.length;
    page.poll();
    await page.settle();
    assert.ok(page.fetched.length > before, "the page kept asking");
    assert.equal(page.el("closed-banner").hidden, true, "an answer takes the banner away");
    assert.match(page.el("threads-body").innerHTML, /Fix x/, "and the list works again");
  });

  it("a filter choice gone from its list is dropped from the next request too", async () => {
    let backends = ["codex", "t3"];
    const page = fakePage({ answer: (url) => (url.startsWith("/api/threads") ? { ...threadsAnswer(url), facets: { bots: [], backends } } : answer(url)) });
    runPage(page);
    await page.settle();
    page.el("filter-backend").value = "codex";
    page.el("filter-backend").fire("change");
    await page.settle();
    assert.equal(page.fetched.at(-1), "/api/threads?state=active&backend=codex&limit=200");
    backends = ["t3"];
    page.poll();
    await page.settle();
    assert.equal(page.el("filter-backend").value, "", "the dropdown shows All backends");
    assert.equal(page.fetched.at(-1), "/api/threads?state=active&limit=200", "and the list asks for all backends, as it shows");
  });

  it("Send test while a save is on its way doesn't drop the save's answer", async () => {
    let releaseSave;
    const saving = new Promise((r) => (releaseSave = r));
    const page = fakePage({
      mode: "setup",
      answer: (url) => (url === "/api/save" ? saving : url === "/api/send-test" ? { ok: true, tested: { ok: true, message: "Delivered — HTTP 200" } } : answer(url)),
    });
    runPage(page);
    page.el("key").value = "Bearer x";
    page.el("setup").fire("submit");
    page.el("test").fire("click");
    await page.settle();
    releaseSave({ ok: true, saved: { bot: BOT_ID, name: "CoreBot", urlHost: "hooks.example.com" } });
    await page.settle();
    assert.equal(page.el("setup").hidden, true, "the form gives way to Saved");
    assert.equal(page.el("key").value, "", "the key is cleared");
    assert.equal(page.el("done-bot").textContent, `CoreBot · ${BOT_ID}`);
    assert.equal(page.el("test-result").textContent, "Delivered — HTTP 200", "the test's own answer shows too");
  });

  it("a bot's own page runs only the webhook form", async () => {
    const page = fakePage({ mode: "setup", answer });
    runPage(page);
    await page.settle();
    assert.deepEqual(page.fetched, [], "no thread list and no status poll");
    assert.ok(page.el("setup").handlers.submit, "the form is wired");
  });
});
