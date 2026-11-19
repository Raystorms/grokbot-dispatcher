// Over 400 lines: takeover is one flow (classifying a user message, the held thread, handback), tested against one fake projection and takeover store.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyNewUserMessages } from "../lib/takeover.js";
import { readTakeovers, updateTakeover } from "../lib/state/takeover-store.js";
import { createWatcherCore, USER_RECHECK_MS } from "../lib/watcher/core/index.js";
import { STEPPED_IN_MESSAGE_MAX, steppedInMessage } from "../lib/watcher/core/step-in.js";

const T0 = "2026-10-21T07:00:00.000Z";
const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };

function userMsg(messageId, at) {
  return { id: `turn-item:message:${messageId}`, type: "user_message", messageId, createdBy: "user", status: "completed", startedAt: at, updatedAt: at, text: "x" };
}

function proj(messages, runtimeRequests = []) {
  return { visibleTurnItems: messages.map((item, position) => ({ position, item })), runtimeRequests };
}

const noSent = { messages: new Map(), requests: new Map() };

describe("classifyNewUserMessages", () => {
  it("keeps what the user typed with the stepped-in message, from either projection shape", () => {
    const typed = { ...userMsg("u1", "2026-10-21T08:05:00.000Z"), text: "I'll take it from here" };
    assert.equal(classifyNewUserMessages(proj([typed]), null, noSent).steppedIn.text, "I'll take it from here");
    const msgs = { messages: [{ id: "u2", role: "user", createdBy: "user", createdAt: "2026-10-21T08:05:00.000Z", text: "stop please" }] };
    assert.equal(classifyNewUserMessages(msgs, null, noSent).steppedIn.text, "stop please");
    assert.equal(classifyNewUserMessages(proj([{ ...typed, text: "  " }]), null, noSent).steppedIn.text, undefined);
  });

  it("the wake's copy of it is redacted and clipped", () => {
    // Built in pieces so the public scan doesn't take the test's fake token for a real one.
    const fake = ["abcdef", "0123456789", "abcdef"].join("");
    const out = steppedInMessage(`use Authorization: ${"Bear" + "er"} ${fake} ${"y".repeat(2000)}`);
    assert.ok(!out.includes(fake));
    assert.equal(out.length, STEPPED_IN_MESSAGE_MAX);
    assert.ok(out.endsWith("…"));
    assert.equal(steppedInMessage("   "), null);
  });

  it("tells the bot's messages, answers to a pending request, and stepping in apart", () => {
    const p = proj(
      [userMsg("launch", "2026-10-21T08:00:00.000Z"), userMsg("steer", "2026-10-21T08:01:00.000Z"), userMsg("free", "2026-10-21T08:05:00.000Z")],
      [{ id: "rq", kind: "user_input", status: "cancelled", createdAt: "2026-10-21T08:00:30.000Z", resolvedAt: "2026-10-21T08:01:01.000Z" }],
    );
    const sent = { messages: new Map([["launch", "CoreBot"]]), requests: new Map() };
    const all = classifyNewUserMessages(p, null, sent);
    assert.equal(all.bot, 1);
    assert.equal(all.answers, 1, "a message typed while the question was pending answers it");
    assert.deepEqual(all.steppedIn, { messageId: "free", at: "2026-10-21T08:05:00.000Z", text: "x" });
    // Only messages after the mark count.
    assert.equal(classifyNewUserMessages(p, "2026-10-21T08:05:00.000Z", sent).steppedIn, null);
  });

  it("a message sent after the request was already resolved is stepping in", () => {
    const p = proj([userMsg("late", "2026-10-21T08:02:00.000Z")], [
      { id: "rq", kind: "command", status: "resolved", createdAt: "2026-10-21T08:00:00.000Z", resolvedAt: "2026-10-21T08:01:00.000Z" },
    ]);
    assert.equal(classifyNewUserMessages(p, null, noSent).steppedIn?.messageId, "late");
  });
});

function thread(overrides = {}) {
  return {
    id: "a",
    projectId: "proj_1",
    title: "CoreBot · T",
    status: "completed",
    latestRunId: "run_1",
    latestRunCompletedAt: "2026-10-21T08:00:10.000Z",
    latestUserMessageAt: "2026-10-21T08:00:00.000Z",
    pendingRuntimeRequest: null,
    ...overrides,
  };
}

const running = (o = {}) => thread({ status: "running", activeRunId: "run_x", latestRunCompletedAt: null, ...o });
const tick = () => new Promise((r) => setImmediate(r));
async function settle(core) {
  for (let i = 0; i < 5; i++) {
    await core.evaluate();
    await tick();
  }
}

function setup({ state, dir, projection, sent = noSent, fetchGate, hasSentLog, now, respond, wake = { wakePolicy: "all" }, tracked = [{ bot: "CoreBot", threadId: "a" }] } = {}) {
  const posts = [];
  const logs = [];
  const takeoverFile = path.join(dir ?? mkdtempSync(path.join(tmpdir(), "gd-takeover-")), "takeover.json");
  const holder = { projection, fetchGate };
  const core = createWatcherCore({
    // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
    wakeDefaults: wake,
    state: state ?? { createdAt: T0, threads: {} },
    baseline: false,
    persist: () => {},
    readTracked: () => tracked,
    readConfig: () => ({ bots: { CoreBot: ENTRY }, userName: "Alex" }),
    post: async (entry, payload) => {
      posts.push(payload);
      return respond ? respond(payload, posts.length) : { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    // A fixed clock unless the test brings one: the fixtures' dates must not age into idle reminders.
    now: now ?? (() => Date.parse("2026-10-21T09:00:00.000Z")),
    fetchProjection: async () => {
      if (holder.fetchGate) await holder.fetchGate;
      return holder.projection;
    },
    readSent: () => sent,
    ...(hasSentLog ? { hasSentLog } : {}),
    readTakeovers: () => readTakeovers({ takeoverFile }),
    updateTakeover: (threadId, fn) => updateTakeover(threadId, fn, { takeoverFile }),
  });
  return { core, posts, logs, holder, takeoverFile };
}

const LAUNCH = userMsg("launch", "2026-10-21T08:00:00.000Z");
const BOT_SENT = { messages: new Map([["launch", "CoreBot"], ["bot2", "CoreBot"]]), requests: new Map() };

describe("watcher: takeover", () => {
  it("a user message being classified keeps the watcher from being idle (the auto-update waits); the step-in sends nothing", async () => {
    let open;
    const fetchGate = new Promise((r) => (open = r));
    const t = setup({ projection: proj([LAUNCH]), sent: BOT_SENT });
    t.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ latestRunCompletedAt: "2026-10-21T06:00:00.000Z" })] });
    await settle(t.core);
    assert.equal(t.core.idle(), true);
    const mine = userMsg("mine", "2026-10-21T08:03:00.000Z");
    t.holder.projection = proj([LAUNCH, mine]);
    t.holder.fetchGate = fetchGate;
    t.core.applyHttpSnapshot({ snapshotSequence: 2, threads: [thread({ latestRunId: "run_2", latestUserMessageAt: mine.updatedAt, latestRunCompletedAt: "2026-10-21T08:03:30.000Z" })] });
    await settle(t.core);
    assert.equal(t.core.idle(), false, "its message is still being classified");
    open();
    await settle(t.core);
    assert.equal(t.core.idle(), true);
    assert.deepEqual(t.posts, [], "no user-stepped-in wake, and the user's own turn is not sent");
    assert.equal(readTakeovers({ takeoverFile: t.takeoverFile }).threads.a.state, "paused");
  });

  it("an answer typed while a question is pending is not a takeover; the next state notifies as normal", async () => {
    const { core, posts, holder, takeoverFile } = setup({ projection: proj([LAUNCH]), sent: BOT_SENT });
    const req = { id: "rq", kind: "user_input", status: "pending", createdAt: "2026-10-21T08:00:30.000Z" };
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [running({ pendingRuntimeRequest: { id: "rq", kind: "user_input", createdAt: req.createdAt } })] });
    await settle(core);
    assert.deepEqual(posts.map((p) => p.status), ["question-pending"]);

    const answer = userMsg("blue", "2026-10-21T08:01:00.000Z");
    holder.projection = proj([LAUNCH, answer], [{ ...req, status: "cancelled", resolvedAt: "2026-10-21T08:01:01.000Z" }]);
    core.applyHttpSnapshot({ snapshotSequence: 2, threads: [running({ latestUserMessageAt: answer.updatedAt })] });
    await settle(core);
    core.applyHttpSnapshot({ snapshotSequence: 3, threads: [thread({ latestUserMessageAt: answer.updatedAt, latestRunCompletedAt: "2026-10-21T08:01:05.000Z" })] });
    await settle(core);
    assert.deepEqual(readTakeovers({ takeoverFile }).threads, {});
    assert.deepEqual(posts.map((p) => p.status), ["question-pending", "completed"]);
  });

  it("the bot's own follow-up is not a takeover", async () => {
    const { core, posts, holder, takeoverFile } = setup({ projection: proj([LAUNCH]), sent: BOT_SENT });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ latestRunCompletedAt: "2026-10-21T06:00:00.000Z" })] });
    await settle(core);
    const own = userMsg("bot2", "2026-10-21T08:02:00.000Z");
    holder.projection = proj([LAUNCH, own]);
    core.applyHttpSnapshot({ snapshotSequence: 2, threads: [thread({ latestRunId: "run_2", latestUserMessageAt: own.updatedAt, latestRunCompletedAt: "2026-10-21T08:02:09.000Z" })] });
    await settle(core);
    assert.deepEqual(readTakeovers({ takeoverFile }).threads, {});
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("a free-form message pauses the thread silently (no wake), and it stays quiet, across a restart, until handback", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-takeover-"));
    const state = { createdAt: T0, threads: {} };
    const first = setup({ dir, state, projection: proj([LAUNCH]), sent: BOT_SENT });
    first.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ latestRunCompletedAt: "2026-10-21T06:00:00.000Z" })] });
    await settle(first.core);
    assert.equal(first.posts.length, 0, "older than the watcher start");

    // The user types while nothing is pending; their turn runs.
    const mine = userMsg("mine", "2026-10-21T08:03:00.000Z");
    first.holder.projection = proj([LAUNCH, mine]);
    first.core.applyHttpSnapshot({ snapshotSequence: 2, threads: [running({ latestRunId: "run_2", latestUserMessageAt: mine.updatedAt })] });
    await settle(first.core);
    assert.deepEqual(first.posts, [], "no user-stepped-in wake");
    const held = readTakeovers({ takeoverFile: first.takeoverFile }).threads.a;
    assert.equal(held.state, "paused");
    assert.equal(held.message, "x", "what they typed is kept for threads and the setup page");
    assert.equal(held.notified, undefined);

    // Their turn completes, they send another: nothing is sent.
    first.core.applyHttpSnapshot({ snapshotSequence: 3, threads: [thread({ latestRunId: "run_2", latestUserMessageAt: mine.updatedAt, latestRunCompletedAt: "2026-10-21T08:03:30.000Z" })] });
    await settle(first.core);
    const more = userMsg("more", "2026-10-21T08:04:00.000Z");
    first.holder.projection = proj([LAUNCH, mine, more]);
    first.core.applyHttpSnapshot({ snapshotSequence: 4, threads: [thread({ latestRunId: "run_3", latestUserMessageAt: more.updatedAt, latestRunCompletedAt: "2026-10-21T08:04:30.000Z" })] });
    await settle(first.core);
    assert.equal(first.posts.length, 0);

    // Restart: same state and takeover file, still quiet.
    const second = setup({ dir, state, sent: BOT_SENT });
    const more2 = userMsg("more2", "2026-10-21T08:05:00.000Z");
    second.holder.projection = proj([LAUNCH, mine, more, more2]);
    second.core.applyHttpSnapshot({ snapshotSequence: 5, threads: [thread({ latestRunId: "run_4", latestUserMessageAt: more2.updatedAt, latestRunCompletedAt: "2026-10-21T08:05:30.000Z" })] });
    await settle(second.core);
    assert.equal(second.posts.length, 0);

    // takeover keeps it held.
    updateTakeover("a", (prev) => ({ ...prev, state: "taken-over" }), { takeoverFile: second.takeoverFile });
    second.core.applyHttpSnapshot({ snapshotSequence: 6, threads: [thread({ latestRunId: "run_5", latestUserMessageAt: more2.updatedAt, latestRunCompletedAt: "2026-10-21T08:06:30.000Z" })] });
    await settle(second.core);
    assert.equal(second.posts.length, 0);

    // handback: resumes from the current state (run_5 completed is not replayed); the next run notifies.
    updateTakeover("a", () => ({ bot: "CoreBot", state: "handed-back", at: "2026-10-21T08:07:00.000Z" }), { takeoverFile: second.takeoverFile });
    await settle(second.core);
    assert.equal(second.posts.length, 0);
    assert.deepEqual(readTakeovers({ takeoverFile: second.takeoverFile }).threads, {});
    second.core.applyHttpSnapshot({ snapshotSequence: 7, threads: [thread({ latestRunId: "run_6", latestUserMessageAt: more2.updatedAt, latestRunCompletedAt: "2026-10-21T08:08:00.000Z" })] });
    await settle(second.core);
    assert.deepEqual(second.posts.map((p) => p.status), ["completed"]);
  });

  it("a paused entry an older watcher never sent its wake for (notified: false) is never sent: the thread just stays paused", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-takeover-"));
    const takeoverFile = path.join(dir, "takeover.json");
    updateTakeover("a", () => ({ bot: "CoreBot", state: "paused", since: "2026-10-21T08:03:00.000Z", messageId: "mine", notified: false }), { takeoverFile });
    const { core, posts } = setup({ dir, state: { createdAt: T0, threads: {}, userSeen: { a: "2026-10-21T08:03:00.000Z" } }, projection: proj([LAUNCH]) });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ latestUserMessageAt: "2026-10-21T08:03:00.000Z", latestRunCompletedAt: "2026-10-21T08:04:00.000Z" })] });
    await settle(core);
    await settle(core);
    assert.deepEqual(posts, []);
  });

  it("holds a thread's notifications while its new message is being classified", async () => {
    let release;
    const fetchGate = new Promise((r) => (release = r));
    const mine = userMsg("mine", "2026-10-21T08:03:00.000Z");
    const { core, posts } = setup({ projection: proj([LAUNCH, mine]), sent: BOT_SENT, fetchGate });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ latestRunCompletedAt: "2026-10-21T06:00:00.000Z" })] });
    await core.evaluate();
    // A quick user turn that already completed by the time the watcher sees it.
    core.applyHttpSnapshot({ snapshotSequence: 2, threads: [thread({ latestRunId: "run_2", latestUserMessageAt: mine.updatedAt, latestRunCompletedAt: "2026-10-21T08:03:30.000Z" })] });
    await settle(core);
    assert.equal(posts.length, 0, "nothing decided while classifying");
    release();
    await settle(core);
    assert.deepEqual(posts, [], "the user's own completed turn is not sent, nor any stepped-in wake");
  });

  it("is off for a bot whose grokbot-dispatcher records nothing it sends (its messages look like the user's)", async () => {
    const mine = userMsg("unknown", "2026-10-21T08:03:00.000Z");
    const { core, posts, takeoverFile } = setup({ projection: proj([LAUNCH, mine]), hasSentLog: () => false });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ latestRunCompletedAt: "2026-10-21T06:00:00.000Z" })] });
    await settle(core);
    core.applyHttpSnapshot({ snapshotSequence: 2, threads: [thread({ latestRunId: "run_2", latestUserMessageAt: mine.updatedAt, latestRunCompletedAt: "2026-10-21T08:03:30.000Z" })] });
    await settle(core);
    assert.deepEqual(readTakeovers({ takeoverFile }).threads, {});
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("looks for a bot's sent log once in a pass, however many threads it has, and again on the next pass", async () => {
    const asked = [];
    let has = false;
    const tracked = [{ bot: "CoreBot", threadId: "a" }, { bot: "CoreBot", threadId: "b" }, { bot: "GuideBot", threadId: "c" }, { bot: "CoreBot", threadId: "d" }];
    const mine = userMsg("unknown", "2026-10-21T08:03:00.000Z");
    const { core, takeoverFile } = setup({ projection: proj([LAUNCH, mine]), tracked, hasSentLog: (bot) => (asked.push(bot), has) });
    const snapshot = (seq, o) => ({ snapshotSequence: seq, threads: tracked.map((t) => thread({ id: t.threadId, latestRunCompletedAt: "2026-10-21T06:00:00.000Z", ...o })) });
    core.applyHttpSnapshot(snapshot(1));
    // First sight of a thread only notes its latest message: nothing to tell apart yet.
    await core.evaluate();
    assert.deepEqual(asked, []);
    await core.evaluate();
    assert.deepEqual(asked, ["CoreBot", "GuideBot"]);
    await core.evaluate();
    assert.deepEqual(asked, ["CoreBot", "GuideBot", "CoreBot", "GuideBot"]);
    // A sent log that appears is seen by the next pass: the user's message is then told from the bot's.
    has = true;
    core.applyHttpSnapshot(snapshot(2, { latestUserMessageAt: mine.updatedAt }));
    await settle(core);
    assert.deepEqual(Object.keys(readTakeovers({ takeoverFile }).threads).sort(), ["a", "b", "c", "d"]);
  });

  it("the bot running takeover silences the thread at once: a wake in its settle window, an unread wake's re-send, the next run's end", async () => {
    const clock = { now: Date.parse("2026-10-21T08:00:10.000Z") };
    const t = setup({ projection: proj([LAUNCH]), sent: BOT_SENT, now: () => clock.now, wake: { wakePolicy: "all", settleSeconds: 120 } });
    // Run 1 ended before the user said anything: its wake goes out once the settle window is over.
    t.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread()] });
    await settle(t.core);
    assert.deepEqual(t.posts, [], "waiting out the settle window");
    clock.now += 3 * 60_000;
    await settle(t.core);
    assert.deepEqual(t.posts.map((p) => p.status), ["completed"]);

    // Run 2 ends; while its wake waits out the window, the user tells the bot in chat they have the thread: it runs takeover.
    t.core.applyHttpSnapshot({ snapshotSequence: 2, threads: [thread({ latestRunId: "run_2", latestRunCompletedAt: new Date(clock.now).toISOString() })] });
    await settle(t.core);
    assert.equal(t.posts.length, 1, "run 2's end waits");
    updateTakeover("a", () => ({ bot: "CoreBot", state: "taken-over", since: new Date(clock.now).toISOString(), at: new Date(clock.now).toISOString() }), { takeoverFile: t.takeoverFile });
    // Past the window, past the first re-send of run 1's unread wake, past a stall window: nothing.
    for (const min of [3, 31, 95]) {
      clock.now += min * 60_000;
      await settle(t.core);
    }
    // The user's own run ends too.
    t.core.applyHttpSnapshot({ snapshotSequence: 3, threads: [thread({ latestRunId: "run_3", latestRunCompletedAt: new Date(clock.now).toISOString() })] });
    await settle(t.core);
    assert.equal(t.posts.length, 1, "nothing sent while the user has it");
  });

  it("a run T3 started from a background task's result (only latestUserMessageAt moves) is no user message: no check, nothing held", async () => {
    const authored = { latestUserAuthoredMessageAt: "2026-10-21T08:00:00.000Z" };
    const t = setup({ projection: proj([LAUNCH]), sent: BOT_SENT });
    t.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ ...authored, latestRunCompletedAt: "2026-10-21T06:00:00.000Z" })] });
    await settle(t.core);
    // The task's result starts run 2 through the user role; the projection never lists it as the user's message.
    t.core.applyHttpSnapshot({
      snapshotSequence: 2,
      threads: [thread({ ...authored, latestRunId: "run_2", latestRunBackgroundWake: true, latestUserMessageAt: "2026-10-21T08:05:00.000Z", latestRunCompletedAt: "2026-10-21T08:06:00.000Z" })],
    });
    await settle(t.core);
    assert.deepEqual(t.posts.map((p) => p.status), ["completed"], "its end goes out at once");
    assert.deepEqual(t.logs.filter((l) => /^user-(check|stepped)/.test(l.event)), [], "nothing to classify, nothing to give up on");
    assert.deepEqual(readTakeovers({ takeoverFile: t.takeoverFile }).threads, {});
    // A message the user does type still moves the authored mark, and is classified.
    const mine = userMsg("mine", "2026-10-21T08:10:00.000Z");
    t.holder.projection = proj([LAUNCH, mine]);
    t.core.applyHttpSnapshot({ snapshotSequence: 3, threads: [running({ latestRunId: "run_3", latestUserAuthoredMessageAt: mine.updatedAt, latestUserMessageAt: mine.updatedAt })] });
    await settle(t.core);
    assert.equal(readTakeovers({ takeoverFile: t.takeoverFile }).threads.a?.state, "paused");
  });

  it("settling still ends tracking while taken over", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-takeover-"));
    const takeoverFile = path.join(dir, "takeover.json");
    updateTakeover("a", () => ({ bot: "CoreBot", state: "taken-over", since: "2026-10-21T08:03:00.000Z", notified: true }), { takeoverFile });
    const { core, posts } = setup({ dir, state: { createdAt: T0, threads: {}, userSeen: { a: "2026-10-21T08:03:00.000Z" } }, projection: proj([LAUNCH]) });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ settledAt: "2026-10-21T08:09:00.000Z", settledOverride: "settled", latestUserMessageAt: "2026-10-21T08:09:00.000Z" })] });
    await settle(core);
    assert.equal(posts.length, 0);
  });
});

// Codex review, round 3: one test per finding.
describe("takeover: review fixes", () => {
  const msg = (id, at, createdBy = "user") => ({ id, role: "user", createdBy, createdAt: at, updatedAt: at, text: "x" });
  const projMsgs = (messages, runtimeRequests = []) => ({ messages, visibleTurnItems: [], runtimeRequests });
  const gate = () => {
    let release;
    const promise = new Promise((r) => (release = r));
    return { promise, release };
  };

  it("serializes writers on a lock file, and takes over a stale lock", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-takeover-"));
    const takeoverFile = path.join(dir, "takeover.json");
    writeFileSync(`${takeoverFile}.lock`, "");
    assert.throws(() => updateTakeover("a", () => ({ state: "handed-back" }), { takeoverFile, lockWaitMs: 50 }), /locked/);
    assert.deepEqual(readTakeovers({ takeoverFile }).threads, {}, "nothing written while another writer holds the lock");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${takeoverFile}.lock`, old, old);
    updateTakeover("a", () => ({ state: "handed-back" }), { takeoverFile, lockWaitMs: 50 });
    assert.equal(readTakeovers({ takeoverFile }).threads.a.state, "handed-back");
  });

  it("does not skip a message the shell reports before the projection shows it", async () => {
    let clock = Date.parse("2026-10-21T08:10:00.000Z");
    const launch = msg("launch", "2026-10-21T08:00:00.000Z");
    const { core, posts, holder, takeoverFile } = setup({ projection: projMsgs([launch]), sent: BOT_SENT, now: () => clock });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ latestRunCompletedAt: "2026-10-21T06:00:00.000Z" })] });
    await settle(core);
    // Shell already has the user's message; the projection fetched for it does not yet.
    core.applyHttpSnapshot({ snapshotSequence: 2, threads: [running({ latestRunId: "run_2", latestUserMessageAt: "2026-10-21T08:03:00.000Z" })] });
    await settle(core);
    assert.equal(posts.length, 0);
    holder.projection = projMsgs([launch, msg("mine", "2026-10-21T08:03:00.000Z")]);
    clock += USER_RECHECK_MS + 1;
    await settle(core);
    assert.deepEqual(posts, []);
    assert.equal(readTakeovers({ takeoverFile }).threads.a?.state, "paused");
  });

  it("handback does not swallow a state reached after the handback", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-takeover-"));
    const takeoverFile = path.join(dir, "takeover.json");
    updateTakeover("a", () => ({ bot: "CoreBot", state: "handed-back", at: "2026-10-21T08:07:00.000Z" }), { takeoverFile });
    const { core, posts } = setup({ dir, state: { createdAt: T0, threads: { a: { key: "completed:run_5" } }, userSeen: { a: "2026-10-21T08:05:00.000Z" } }, projection: proj([LAUNCH]) });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ latestRunId: "run_6", latestUserMessageAt: "2026-10-21T08:05:00.000Z", latestRunCompletedAt: "2026-10-21T08:07:30.000Z" })] });
    await settle(core);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("a classification started before a handback does not pause the thread again", async () => {
    const g = gate();
    const dir = mkdtempSync(path.join(tmpdir(), "gd-takeover-"));
    const takeoverFile = path.join(dir, "takeover.json");
    const { core, posts, holder } = setup({ dir, projection: projMsgs([msg("launch", "2026-10-21T08:00:00.000Z"), msg("mine", "2026-10-21T08:03:00.000Z")]), sent: BOT_SENT });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ latestRunCompletedAt: "2026-10-21T06:00:00.000Z" })] });
    await settle(core);
    holder.fetchGate = g.promise;
    core.applyHttpSnapshot({ snapshotSequence: 2, threads: [thread({ latestRunCompletedAt: "2026-10-21T06:00:00.000Z", latestUserMessageAt: "2026-10-21T08:03:00.000Z" })] });
    await core.evaluate(); // fetch for the check is now pending
    updateTakeover("a", () => ({ bot: "CoreBot", state: "handed-back", at: "2026-10-21T08:04:00.000Z" }), { takeoverFile });
    await core.evaluate(); // handback applied
    g.release();
    await settle(core);
    assert.deepEqual(readTakeovers({ takeoverFile }).threads, {});
    assert.deepEqual(posts, []);
  });

  it("an older delivery finishing after a handback does not replay what the handback absorbed", async () => {
    const g = gate();
    const dir = mkdtempSync(path.join(tmpdir(), "gd-takeover-"));
    const takeoverFile = path.join(dir, "takeover.json");
    const launch = msg("launch", "2026-10-21T08:00:00.000Z");
    const state = { createdAt: T0, threads: {} };
    const { core, posts, holder } = setup({
      dir,
      state,
      projection: projMsgs([launch]),
      sent: BOT_SENT,
      respond: (payload) => (payload.status === "completed" && payload.at === "2026-10-21T08:01:00.000Z" ? g.promise.then(() => ({ ok: true, status: 200, attempts: 1 })) : { ok: true, status: 200, attempts: 1 }),
    });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [running({ latestRunId: "run_1" })] });
    await settle(core);
    core.applyHttpSnapshot({ snapshotSequence: 2, threads: [thread({ latestRunId: "run_1", latestRunCompletedAt: "2026-10-21T08:01:00.000Z" })] });
    void core.evaluate(); // completed:run_1 in flight
    await tick();
    // The user steps in and their turn completes, all while that delivery is stuck.
    holder.projection = projMsgs([launch, msg("mine", "2026-10-21T08:03:00.000Z")]);
    core.applyHttpSnapshot({ snapshotSequence: 3, threads: [thread({ latestRunId: "run_2", latestUserMessageAt: "2026-10-21T08:03:00.000Z", latestRunCompletedAt: "2026-10-21T08:03:30.000Z" })] });
    await settle(core);
    updateTakeover("a", () => ({ bot: "CoreBot", state: "handed-back", at: "2026-10-21T08:05:00.000Z" }), { takeoverFile });
    await settle(core);
    g.release();
    await settle(core);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.equal(state.threads.a.key, "completed:run_2");
  });

  it("a state queued behind a delivery waits for an ongoing classification", async () => {
    const post = gate();
    const fetch = gate();
    const launch = msg("launch", "2026-10-21T08:00:00.000Z");
    const { core, posts, holder } = setup({
      projection: projMsgs([launch]),
      sent: BOT_SENT,
      respond: (payload) => (payload.at === "2026-10-21T08:01:00.000Z" ? post.promise.then(() => ({ ok: true, status: 200, attempts: 1 })) : { ok: true, status: 200, attempts: 1 }),
    });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [running({ latestRunId: "run_1" })] });
    await settle(core);
    core.applyHttpSnapshot({ snapshotSequence: 2, threads: [thread({ latestRunId: "run_1", latestRunCompletedAt: "2026-10-21T08:01:00.000Z" })] });
    void core.evaluate(); // A in flight
    await tick();
    core.applyHttpSnapshot({ snapshotSequence: 3, threads: [thread({ latestRunId: "run_2", latestRunCompletedAt: "2026-10-21T08:02:00.000Z" })] });
    void core.evaluate(); // B queued behind A
    await tick();
    holder.fetchGate = fetch.promise;
    holder.projection = projMsgs([launch, msg("mine", "2026-10-21T08:03:00.000Z")]);
    core.applyHttpSnapshot({ snapshotSequence: 4, threads: [thread({ latestRunId: "run_2", latestRunCompletedAt: "2026-10-21T08:02:00.000Z", latestUserMessageAt: "2026-10-21T08:03:00.000Z" })] });
    void core.evaluate(); // classification pending
    await tick();
    post.release();
    await settle(core);
    fetch.release();
    await settle(core);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("nothing is sent for an older watcher's unsent stepped-in entry once the thread is settled either", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-takeover-"));
    const takeoverFile = path.join(dir, "takeover.json");
    updateTakeover("a", () => ({ bot: "CoreBot", state: "paused", since: "2026-10-21T08:03:00.000Z", messageId: "mine", notified: false }), { takeoverFile });
    const { core, posts } = setup({ dir, state: { createdAt: T0, threads: {}, userSeen: { a: "2026-10-21T08:03:00.000Z" } }, projection: proj([LAUNCH]) });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread({ latestUserMessageAt: "2026-10-21T08:03:00.000Z" })] });
    const evaluating = core.evaluate(); // schedules the wake
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 2, location: "active", thread: thread({ latestUserMessageAt: "2026-10-21T08:03:00.000Z", settledAt: "2026-10-21T08:09:00.000Z", settledOverride: "settled" }) },
    ]);
    await evaluating;
    await settle(core);
    assert.deepEqual(posts, []);
  });

  it("a message T3 or an agent wrote is not the user stepping in", () => {
    const p = projMsgs([msg("sys", "2026-10-21T08:03:00.000Z", "system"), msg("agent", "2026-10-21T08:04:00.000Z", "agent")]);
    const r = classifyNewUserMessages(p, "2026-10-21T08:00:00.000Z", noSent);
    assert.equal(r.steppedIn, null);
    assert.equal(r.other, 2);
    assert.equal(r.seenUpTo, "2026-10-21T08:04:00.000Z");
  });
});
