// A delegated helper's requests (T3's delegate_task children, lib/wake/helpers.js): they wake the bot as the thread's
// own do, once each, name the helper (and warn when it runs narrower than its parent), show in the parent's `read`, and
// the parent's `approve` / `answer` answer them on the helper's thread (lib/backend/t3/helper-requests.js).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { deriveNotifyState } from "../lib/wake/derive.js";
import { helperBlock, helperRequestOf, helpersWaiting, shownRequestId } from "../lib/wake/helpers.js";
import { wakeHints } from "../lib/wake/hints.js";
import { hasLiveHelper, requestThread } from "../lib/backend/t3/helper-requests.js";
import { answerThreadQuestion, respondToApproval } from "../lib/backend/t3/thread-manage.js";
import { buildReadView } from "../lib/backend/t3/thread-read.js";
import { reviewWithFor } from "../lib/usage/review.js";
import { THREAD_ID } from "./fixtures.js";

const T0 = "2026-11-30T11:00:00.000Z";
const at = (sec) => new Date(Date.parse(T0) + sec * 1000).toISOString();
const run = (n) => `run:${THREAD_ID}:ordinal:${n}`;
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

/** The parent: full access, its turn ended with a delegated task still out (so its own wake is held). */
const parent = (o = {}) => ({
  id: THREAD_ID,
  projectId: "proj_1",
  title: "Parent",
  runtimeMode: "full-access",
  status: "completed",
  latestRunId: run(1),
  activeRunId: null,
  latestRunRequestedAt: at(0),
  latestRunStartedAt: at(0),
  latestRunCompletedAt: at(30),
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [{ taskId: "task_1", kind: "subagent", childThreadId: "th_helper", description: "Simplify" }],
  ...o,
});
/** A helper delegate_task started for `parentId`, waiting on `request` (or nothing). */
const helper = (o = {}) => ({
  id: "th_helper",
  projectId: "proj_1",
  title: "Simplify the diff",
  runtimeMode: "approval-required",
  creationSource: "mcp",
  status: "running",
  activeRunId: "run_h1",
  latestRunId: "run_h1",
  activityRunStatus: "waiting",
  lineage: { parentThreadId: THREAD_ID, relationshipToParent: "subagent", rootThreadId: THREAD_ID },
  pendingRuntimeRequest: null,
  ...o,
});
const asks = (id, sec, kind = "command") => ({ id, kind, createdAt: at(sec) });
const byId = (...threads) => new Map(threads.map((t) => [t.id, t]));

describe("which helper request a thread takes up (lib/wake/helpers.js)", () => {
  it("a helper's, a helper's helper's, the oldest first; never another thread's, a provider's own subagent's or a sign-in", () => {
    const own = helper({ pendingRuntimeRequest: asks("a2", 20) });
    const nested = helper({ id: "th_nested", lineage: { parentThreadId: "th_helper", relationshipToParent: "subagent", rootThreadId: THREAD_ID }, pendingRuntimeRequest: asks("a1", 10) });
    assert.equal(helperRequestOf(THREAD_ID, byId(parent(), own, nested)).request.id, "a1");
    assert.equal(helperRequestOf(THREAD_ID, byId(parent(), own)).threadId, "th_helper");
    const others = [
      helper({ lineage: { parentThreadId: "th_other", relationshipToParent: "subagent", rootThreadId: "th_other" }, pendingRuntimeRequest: asks("x", 1) }),
      helper({ creationSource: "provider", pendingRuntimeRequest: asks("x", 1) }),
      helper({ pendingRuntimeRequest: asks("x", 1, "auth_refresh") }),
      helper({ archivedAt: at(5), pendingRuntimeRequest: asks("x", 1) }),
      helper({ lineage: { parentThreadId: THREAD_ID, relationshipToParent: "fork", rootThreadId: THREAD_ID }, pendingRuntimeRequest: asks("x", 1) }),
    ];
    for (const t of others) assert.equal(helperRequestOf(THREAD_ID, byId(parent(), t)), null, JSON.stringify(t));
    // A level the shell leaves out: T3's lineage root still says whose it is.
    const orphan = helper({ id: "th_deep", lineage: { parentThreadId: "th_gone", relationshipToParent: "subagent", rootThreadId: THREAD_ID }, pendingRuntimeRequest: asks("a3", 5) });
    assert.equal(helperRequestOf(THREAD_ID, byId(parent(), orphan)).request.id, "a3");
    assert.equal(helperRequestOf(THREAD_ID, undefined), null);
  });

  it("the request shown is the thread's own first, else its helper's", () => {
    const h = helper({ pendingRuntimeRequest: asks("a1", 10) });
    assert.equal(shownRequestId(parent(), byId(parent(), h)), "a1");
    assert.equal(shownRequestId(parent({ pendingRuntimeRequest: asks("own", 12) }), byId(parent(), h)), "own");
    assert.equal(shownRequestId(parent(), byId(parent())), null);
  });

  it("warns when the helper runs narrower than its parent, and only then", () => {
    const narrow = helperBlock({ threadId: "th_helper", title: "Simplify", runtimeMode: "approval-required" }, "full-access");
    assert.equal(narrow.narrower, true);
    assert.equal(narrow.parentRuntimeMode, "full-access");
    assert.match(narrow.warning, /"approval-required", narrower than this thread's "full-access".*Leave runtimeMode out of delegate_task/);
    const same = helperBlock({ threadId: "th_helper", title: "Simplify", runtimeMode: "auto" }, "auto");
    assert.deepEqual(same, { threadId: "th_helper", title: "Simplify", runtimeMode: "auto" });
  });
});

describe("deriveNotifyState with a helper waiting", () => {
  it("is the helper's approval or question, keyed by its request, while the thread has none of its own", () => {
    const threads = byId(parent(), helper({ pendingRuntimeRequest: asks("a1", 40) }));
    const d = deriveNotifyState(parent(), Date.parse(at(60)), { pendingWork: pendingWork(parent()), threads });
    assert.deepEqual({ ...d, helper: d.helper.threadId }, { status: "approval-pending", key: "approval:a1", at: at(40), helper: "th_helper" });
    assert.equal(d.helper.narrower, true);
    const q = deriveNotifyState(parent(), Date.parse(at(60)), { threads: byId(parent(), helper({ pendingRuntimeRequest: asks("q1", 40, "user_input") })) });
    assert.equal(q.key, "question:q1");
    // Its own request first; without the shell's threads, only its own count.
    assert.equal(deriveNotifyState(parent({ pendingRuntimeRequest: asks("own", 50) }), Date.parse(at(60)), { threads }).key, "approval:own");
    assert.equal(deriveNotifyState(parent(), Date.parse(at(60)), { pendingWork: pendingWork(parent()) }), null);
  });
});

/** The watcher core with the parent tracked; `projections` by thread id answer its projection reads. */
function setup() {
  const posts = [];
  const logs = [];
  const clock = { now: Date.parse(T0) };
  const projections = new Map();
  const core = createWatcherCore({
    pendingWork,
    state: { createdAt: "2026-11-30T06:00:00.000Z", threads: {} },
    persist: () => true,
    persistCoalesceMs: 60_000,
    readTracked: () => [{ bot: "CoreBot", threadId: THREAD_ID }],
    readConfig: () => ({ bots: { CoreBot: { url: "https://hooks.example/x", key: "k", header: "Authorization" } } }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: () => {},
    fetchProjection: async (threadId) => projections.get(threadId) ?? { runtimeRequests: [], turnItems: [] },
    readSent: () => ({ messages: new Map(), requests: new Map() }),
    lastReadAt: () => null,
    readTakeovers: () => ({ threads: {} }),
    updateTakeover: () => null,
  });
  let seq = 1;
  const show = async (sec, ...threads) => {
    clock.now = Date.parse(at(sec));
    if (threads.length) core.applyStreamValues(threads.map((thread) => ({ kind: "thread.updated", sequence: ++seq, thread })));
    for (let i = 0; i < 3; i++) {
      await core.evaluate();
      await flush();
    }
  };
  const start = async (...threads) => {
    core.applyHttpSnapshot({ snapshotSequence: 1, threads });
    await core.evaluate();
  };
  return { posts, logs, projections, show, start };
}

const helperProjection = (status = "pending") => ({
  thread: { id: "th_helper", title: "Simplify the diff", runtimeMode: "approval-required" },
  runtimeRequests: [{ id: "a1", kind: "command", status, createdAt: at(40), responseCapability: { type: "live", providerSessionId: "s" } }],
  turnItems: [{ type: "approval_request", requestId: "a1", requestKind: "command", detail: "npm test", options: [{ decision: "accept" }, { decision: "decline" }] }],
});

describe("the watcher wakes the bot for a helper's request", () => {
  it("once, as the parent's approval, naming the helper, with a warning that it runs narrower and the helper's detail", async () => {
    const s = setup();
    await s.start(parent(), helper());
    s.projections.set("th_helper", helperProjection());
    const waiting = helper({ pendingRuntimeRequest: asks("a1", 40) });
    await s.show(40, waiting);
    await s.show(50);
    await s.show(120, waiting);
    await s.show(300);
    assert.equal(s.posts.length, 1, JSON.stringify(s.posts.map((p) => p.status)));
    const wake = s.posts[0];
    assert.equal(wake.threadId, THREAD_ID);
    assert.equal(wake.status, "approval-pending");
    assert.equal(wake.helper.threadId, "th_helper");
    assert.equal(wake.helper.title, "Simplify the diff");
    assert.equal(wake.helper.runtimeMode, "approval-required");
    assert.match(wake.helper.warning, /narrower than this thread's "full-access"/);
    assert.equal(wake.approval.kind, "command");
    assert.match(wakeHints(wake).next, /delegated helper \(approve on this thread answers it\)/);
  });

  it("goes out even when the thread's latest run is a follow-up cancelled before it started", async () => {
    const s = setup();
    const cancelled = parent({ status: "cancelled", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: at(35) });
    await s.start(cancelled, helper());
    s.projections.set("th_helper", helperProjection());
    await s.show(40, helper({ pendingRuntimeRequest: asks("a1", 40) }));
    await s.show(60);
    assert.deepEqual(s.posts.map((p) => [p.status, p.helper?.threadId, p.unstarted]), [["approval-pending", "th_helper", undefined]]);
  });

  it("answered on the helper before its wake went out: nothing is sent", async () => {
    const s = setup();
    await s.start(parent(), helper());
    s.projections.set("th_helper", helperProjection());
    await s.show(40, helper({ pendingRuntimeRequest: asks("a1", 40) }));
    // Answered within the short window approvals wait out for others asked close together.
    s.projections.set("th_helper", helperProjection("resolved"));
    await s.show(41, helper({ pendingRuntimeRequest: null, activityRunStatus: "running" }));
    await s.show(120);
    assert.deepEqual(s.posts.map((p) => p.status), []);
  });
});

/** Fake T3: projections by thread id over its socket, `shell` over HTTP; dispatched commands recorded. */
function fakeT3(byThread, shell = { threads: [] }) {
  const sent = [];
  class FakeWs {
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let exit;
      if (msg.tag === "orchestration.getThreadProjection") exit = { _tag: "Success", value: byThread[msg.payload.threadId] ?? { runtimeRequests: [] } };
      else {
        sent.push(msg.payload);
        exit = { _tag: "Success", value: { sequence: 7 } };
      }
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: msg.id, exit }) }), 0);
    }
    close() {}
  }
  return { sent, deps: { WebSocket: FakeWs, serverRuntime: { baseUrl: "http://127.0.0.1:1" }, fetch: async (url) => ({ ok: true, json: async () => (String(url).endsWith("/api/orchestration/shell") ? shell : { ticket: "t" }) }) } };
}

const live = { type: "live", providerSessionId: "s" };
const parentProjection = (subagents) => ({ thread: { id: "t1", runtimeMode: "full-access" }, runs: [], runtimeRequests: [], turnItems: [], subagents });
const delegated = (childThreadId, status = "waiting") => ({ origin: "app_owned", childThreadId, status });
/** The shell with helper `id` of t1 waiting on `request`. */
const shellWith = (id, request) => ({ threads: [helper({ id, lineage: { parentThreadId: "t1", relationshipToParent: "subagent", rootThreadId: "t1" }, pendingRuntimeRequest: request })] });

describe("approve and answer on the parent answer the helper's request", () => {
  it("looks for helpers only while the thread lists a delegate_task helper still live", () => {
    assert.equal(hasLiveHelper(parentProjection([delegated("h1")])), true);
    assert.equal(hasLiveHelper(parentProjection([delegated("h2", "completed"), delegated("h3", "cancelled"), { origin: "provider_native", childThreadId: null, status: "running" }])), false);
    assert.deepEqual(helpersWaiting(THREAD_ID, [parent(), helper({ pendingRuntimeRequest: asks("b", 20) }), helper({ id: "th_2", pendingRuntimeRequest: asks("a", 10) })]).map((h) => h.request.id), ["a", "b"]);
  });

  it("approve with no request named, and with the helper's request id, goes to the helper's thread", async () => {
    const helperP = { thread: { id: "h1" }, runs: [], runtimeRequests: [{ id: "a1", kind: "command", status: "pending", responseCapability: live }], turnItems: [] };
    const { sent, deps } = fakeT3({ t1: parentProjection([delegated("h1")]), h1: helperP }, shellWith("h1", asks("a1", 10)));
    const out = await respondToApproval("tok", { threadId: "t1", decision: "accept" }, deps);
    assert.deepEqual([out.requestId, out.helperThreadId], ["a1", "h1"]);
    assert.deepEqual([sent[0].type, sent[0].threadId, sent[0].requestId, sent[0].decision], ["runtime-request.respond", "h1", "a1", "accept"]);
    const named = await respondToApproval("tok", { threadId: "t1", requestId: "a1", decision: "decline" }, deps);
    assert.equal(named.helperThreadId, "h1");
    const all = await respondToApproval("tok", { threadId: "t1", decision: "accept", all: true }, deps);
    assert.deepEqual([all.requestIds, all.helperThreadId], [["a1"], "h1"]);
  });

  it("answer goes to the helper's question; the thread's own request stays on the thread", async () => {
    const q = { id: "q1", kind: "user_input", status: "pending", responseCapability: live };
    const helperP = { thread: { id: "h1" }, runs: [], runtimeRequests: [q], turnItems: [{ type: "user_input_request", requestId: "q1", questions: [{ id: "x", question: "Which?", options: [{ label: "Blue" }] }] }] };
    const { sent, deps } = fakeT3({ t1: parentProjection([delegated("h1")]), h1: helperP }, shellWith("h1", asks("q1", 10, "user_input")));
    const out = await answerThreadQuestion("tok", { threadId: "t1", answer: "Blue" }, deps);
    assert.deepEqual([out.requestId, out.helperThreadId, sent[0].threadId], ["q1", "h1", "h1"]);
    const own = { ...parentProjection([delegated("h1")]), runtimeRequests: [{ id: "own", kind: "command", status: "pending", responseCapability: live }] };
    const t = fakeT3({ t1: own, h1: helperP }, shellWith("h1", asks("q1", 10, "user_input")));
    assert.equal(await requestThread("tok", "t1", { want: "approval" }, t.deps).then((r) => r.threadId), "t1");
  });

  it("two helpers waiting and none named: refused, as the thread's own two are; --all takes the oldest helper's", async () => {
    const ask = (id, sec) => ({ id, kind: "command", status: "pending", createdAt: at(sec), responseCapability: live });
    const shell = { threads: [...shellWith("h1", asks("a1", 10)).threads, ...shellWith("h2", asks("a2", 20)).threads] };
    const byThread = { t1: parentProjection([delegated("h1"), delegated("h2")]), h1: { thread: { id: "h1" }, runtimeRequests: [ask("a1", 10)] }, h2: { thread: { id: "h2" }, runtimeRequests: [ask("a2", 20)] } };
    const { sent, deps } = fakeT3(byThread, shell);
    await assert.rejects(respondToApproval("tok", { threadId: "t1", decision: "accept" }, deps), /delegated helpers have 2 pending approvals; pass --request <id> \(a1, a2\)/);
    const all = await respondToApproval("tok", { threadId: "t1", decision: "accept", all: true }, deps);
    assert.deepEqual([all.requestIds, all.helperThreadId, sent[0].threadId], [["a1"], "h1", "h1"]);
  });

  it("finds a helper the shell shows waiting even when the thread's own tasks have all ended (a helper's helper)", async () => {
    const nested = helper({ id: "h2", lineage: { parentThreadId: "h1", relationshipToParent: "subagent", rootThreadId: "t1" }, pendingRuntimeRequest: asks("a2", 10) });
    const h2 = { thread: { id: "h2" }, runs: [], runtimeRequests: [{ id: "a2", kind: "command", status: "pending", responseCapability: live }], turnItems: [] };
    const { sent, deps } = fakeT3({ t1: parentProjection([delegated("h1", "completed")]), h2 }, { threads: [nested] });
    const out = await respondToApproval("tok", { threadId: "t1", decision: "accept" }, deps);
    assert.deepEqual([out.requestId, out.helperThreadId, sent[0].threadId], ["a2", "h2", "h2"]);
  });

  it("a helper's request answered in the app before the bot's approve: already-answered, nothing sent", async () => {
    const done = { id: "a1", kind: "command", status: "resolved", decision: "accept", resolvedAt: at(50), responseCapability: live };
    const { sent, deps } = fakeT3({ t1: parentProjection([delegated("h1", "running")]), h1: { thread: { id: "h1" }, runtimeRequests: [done] } }, shellWith("h1", null));
    await assert.rejects(respondToApproval("tok", { threadId: "t1", requestId: "a1", decision: "accept" }, deps), (e) => e.code === "already-answered");
    assert.deepEqual(sent, []);
  });

  it("with nothing pending anywhere, the thread's own error says so", async () => {
    const { deps } = fakeT3({ t1: parentProjection([delegated("h1")]), h1: { thread: { id: "h1" }, runtimeRequests: [] } }, shellWith("h1", null));
    await assert.rejects(respondToApproval("tok", { threadId: "t1", decision: "accept" }, deps), /no pending approval/);
  });
});

describe("read lists a helper's request in the parent's waiting", () => {
  it("after the thread's own, with the helper and its narrower-mode warning; no 'nothing is waiting' note then", () => {
    const answered = { id: "old", kind: "command", status: "resolved", resolvedAt: at(5) };
    const own = { thread: { id: THREAD_ID, runtimeMode: "full-access" }, runs: [], runtimeRequests: [answered], turnItems: [], visibleTurnItems: [] };
    const helpers = [{ threadId: "th_helper", title: "Simplify the diff", runtimeMode: "approval-required", projection: helperProjection() }];
    const { view } = buildReadView(own, null, { helpers });
    assert.equal(view.note, undefined);
    assert.equal(view.waiting.length, 1);
    const [w] = view.waiting;
    assert.deepEqual([w.type, w.requestId, w.helper.threadId, w.helper.narrower], ["approval", "a1", "th_helper", true]);
    assert.match(buildReadView(own, null, {}).view.note, /Nothing is waiting/);
    assert.deepEqual(buildReadView(own, null, { helpers: [{ ...helpers[0], projection: helperProjection("resolved") }] }).view.waiting, []);
  });
});

describe("the delegate_task a review loop suggests", () => {
  it("tells the thread to leave runtimeMode out", () => {
    assert.match(reviewWithFor({ instance: "claudeAgent", model: "opus", effort: "high" }), /delegate_task with that instance, model and effort, leaving runtimeMode out/);
  });
});
