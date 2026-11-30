// Over 400 lines: one fake core and clock for every way a group holds, carries and lets go of its members.
// Wake groups (lib/watcher/core/groups.js): a member's `completed` is held while another member of its group still
// works, and the next wake for any member carries every held one in its `group` block. Only `completed` is held;
// one held past the cap, or whose group has nobody left working, goes out by itself.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { parseGroupName, resolveGroupHoldMs, DEFAULT_GROUP_HOLD_MS } from "../lib/wake/group.js";
import { withHints } from "../lib/wake/hints.js";
import { SNOOZE_INDEFINITE_UNTIL } from "../lib/thread-snooze.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { trackedThreads, upsertThread } from "../lib/state/thread-store.js";
import { cliEnv } from "./cli-env.js";
import { BOT_ID, OTHER_BOT_ID, OTHER_THREAD_ID, THREAD_ID } from "./fixtures.js";

const MIN = 60_000;
const T0 = "2026-10-23T09:00:00.000Z";
const iso = (min) => new Date(Date.parse(T0) + min * MIN).toISOString();
const run = (id, n) => `run:${id}:ordinal:${n}`;
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const shell = (id, o = {}) => ({
  id,
  projectId: "proj_1",
  title: `Part ${id}`,
  status: "completed",
  latestRunId: run(id, 1),
  activeRunId: null,
  latestRunRequestedAt: iso(0),
  latestRunStartedAt: iso(0),
  latestRunCompletedAt: iso(1),
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  ...o,
});
const running = (id, n = 1, o = {}) => shell(id, { status: "running", latestRunId: run(id, n), activeRunId: run(id, n), latestRunCompletedAt: null, ...o });
const completed = (id, n, doneMin, o = {}) => shell(id, { latestRunId: run(id, n), latestRunStartedAt: iso(doneMin - 1), latestRunCompletedAt: iso(doneMin), ...o });
const asking = (id, n = 1) => running(id, n, { pendingRuntimeRequest: { id: "req_1", kind: "user_input" } });

/**
 * Two threads of CoreBot in group `ship` (and any `extra` tracked records), on a fake clock; no settle window. `reads`:
 * when the bot last ran `read` on each thread (the read state), set by the test as it goes.
 */
function setup({ state: saved, tracked: trackedIn, settleSeconds = 0, dryRun = false, gate = null, takeovers = null } = {}) {
  const reads = {};
  const clock = { now: Date.parse(T0) };
  const posts = [];
  const logs = [];
  const timers = [];
  const state = saved ?? { createdAt: "2026-10-23T06:00:00.000Z", threads: {} };
  const tracked = trackedIn ?? [
    { bot: "CoreBot", threadId: "th_a", group: "ship" },
    { bot: "CoreBot", threadId: "th_b", group: "ship" },
  ];
  const core = createWatcherCore({
    pendingWork,
    state,
    persist: () => {},
    readTracked: () => tracked,
    readConfig: () => ({ bots: { CoreBot: { url: "https://hooks.example/x", key: "k", header: "Authorization" } }, wake: { CoreBot: { settleSeconds } } }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    readAtOf: () => reads,
    dryRun,
    // Takeover on (as in a lane) when the test brings takeover.json's entries.
    ...(takeovers
      ? {
          fetchProjection: async () => ({ visibleTurnItems: [] }),
          readSent: () => ({ messages: new Map(), requests: new Map() }),
          readTakeovers: () => ({ threads: takeovers }),
          updateTakeover: () => null,
        }
      : {}),
    fetchResultProjection: async (threadId) => (await gate?.(threadId), {
      runs: [],
      visibleTurnItems: [{ position: 1, item: { id: `m_${threadId}`, type: "assistant_message", runId: run(threadId, 1), text: `Done with ${threadId}.`, completedAt: iso(1) } }],
    }),
  });
  let seq = 1;
  const threads = new Map();
  const show = async (min, ...shown) => {
    clock.now = Date.parse(iso(min));
    for (const t of shown) threads.set(t.id, t);
    core.applyStreamValues(shown.map((thread) => ({ kind: "thread.updated", sequence: ++seq, thread })));
    for (let i = 0; i < 3; i++) {
      for (const t of timers.splice(0)) {
        if (t.due <= clock.now) t.fn();
        else timers.push(t);
      }
      await core.evaluate();
      await flush();
    }
  };
  const start = async (...shown) => {
    for (const t of shown) threads.set(t.id, t);
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: shown });
    await core.evaluate();
    await flush();
  };
  return { core, posts, logs, state, tracked, show, start, reads };
}

describe("wake groups: names and the cap", () => {
  it("takes plain names, `off` to leave, and refuses the rest", () => {
    assert.equal(parseGroupName(" ship-1.b_2 "), "ship-1.b_2");
    assert.equal(parseGroupName("OFF"), null);
    for (const bad of ["", "-x", "a b", "x".repeat(61), "é"]) assert.throws(() => parseGroupName(bad), /Invalid group name/);
  });

  it("the cap: env over notify.json, clamped to 1 minute … 12 hours, else an hour", () => {
    assert.equal(resolveGroupHoldMs({}), DEFAULT_GROUP_HOLD_MS);
    assert.equal(resolveGroupHoldMs({ config: { groupHoldMinutes: 30 } }), 30 * MIN);
    assert.equal(resolveGroupHoldMs({ env: { GROKBOT_DISPATCHER_GROUP_HOLD_MINUTES: "5" }, config: { groupHoldMinutes: 30 } }), 5 * MIN);
    assert.equal(resolveGroupHoldMs({ config: { groupHoldMinutes: 100000 } }), 12 * 60 * MIN);
    assert.equal(resolveGroupHoldMs({ config: { groupHoldMinutes: "soon" } }), DEFAULT_GROUP_HOLD_MS);
  });
});

describe("wake groups: holding and carrying", () => {
  it("a member snoozed while it works doesn't hold the others: their wakes go out as if it had left", async () => {
    const s = setup();
    await s.start(running("th_a"), { ...running("th_b"), snoozedUntil: SNOOZE_INDEFINITE_UNTIL });
    await s.show(1, completed("th_a", 1, 1));
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.status]), [["th_a", "completed"]]);
  });

  it("the first member to finish waits; the last one's wake carries it, with its result, and it is never sent again", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    assert.deepEqual(s.posts, [], "A is held while B works");
    assert.ok(s.logs.some((l) => l.event === "wake-group-held" && l.threadId === "th_a" && l.group === "ship"));

    await s.show(9, completed("th_b", 1, 9));
    assert.equal(s.posts.length, 1);
    const [wake] = s.posts;
    assert.equal(wake.threadId, "th_b");
    assert.equal(wake.status, "completed");
    assert.equal(wake.group.name, "ship");
    assert.equal(wake.group.complete, true);
    assert.equal(wake.group.members.length, 1);
    const [a] = wake.group.members;
    assert.deepEqual([a.threadId, a.state, a.status, a.runId], ["th_a", "carried", "completed", run("th_a", 1)]);
    assert.match(a.result.lastMessage.text, /Done with th_a/);
    assert.equal(withHints(wake).next, "group-done: act on every member's result");

    // The state file keeps no result text, B's nor the carried A's.
    assert.equal(s.state.threads.th_b.payload.group.members[0].result, undefined);
    assert.equal(s.state.threads.th_b.payload.result, undefined);
    // A is told: no wake of its own later (not as an unwoken stall either), however long it sits.
    await s.show(40, completed("th_a", 1, 1), completed("th_b", 1, 9));
    await s.show(200, completed("th_a", 1, 1), completed("th_b", 1, 9));
    assert.equal(s.posts.length, 1);
  });

  it("only `completed` waits: a question goes out at once and carries the held member", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    await s.show(3, asking("th_b"));
    assert.equal(s.posts.length, 1);
    assert.equal(s.posts[0].status, "question-pending");
    assert.deepEqual(
      s.posts[0].group.members.map((m) => [m.threadId, m.state]),
      [["th_a", "carried"]],
    );
    assert.equal(s.posts[0].group.complete, true, "nothing else is working: B is waiting on the bot");
    // B then finishes: A already reached the bot, so B's wake lists it as told.
    await s.show(6, completed("th_b", 1, 6));
    assert.equal(s.posts.length, 2);
    assert.deepEqual(s.posts[1].group.members.map((m) => [m.threadId, m.state]), [["th_a", "told"]]);
  });

  it("a failed member wakes at once; the working one is listed as working", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(2, completed("th_a", 1, 2, { status: "failed" }));
    assert.equal(s.posts.length, 1);
    assert.equal(s.posts[0].status, "failed");
    assert.deepEqual(s.posts[0].group, { name: "ship", complete: false, members: [{ threadId: "th_b", title: "Part th_b", state: "working" }] });
  });

  it("a held member goes out by itself past the cap, marked groupTimeout, with the rest still working", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    await s.show(50, completed("th_a", 1, 1), running("th_b"));
    assert.deepEqual(s.posts, []);
    await s.show(62, completed("th_a", 1, 1), running("th_b"));
    assert.equal(s.posts.length, 1);
    assert.deepEqual([s.posts[0].threadId, s.posts[0].groupTimeout, s.posts[0].group.complete], ["th_a", true, false]);
    assert.equal(withHints(s.posts[0]).next, "group-timeout: act on what is done, the rest still works");
    assert.match(s.posts[0].result.lastMessage.text, /Done with th_a/);
    // B finishing later is a wake of its own, A listed as told.
    await s.show(70, completed("th_b", 1, 70));
    assert.equal(s.posts.length, 2);
    assert.deepEqual(s.posts[1].group.members.map((m) => m.state), ["told"]);
  });

  it("a held member whose group has nobody left working (the other settled) goes out by itself", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    assert.deepEqual(s.posts, []);
    await s.show(4, completed("th_a", 1, 1), running("th_b", 1, { settledAt: iso(4) }));
    assert.equal(s.posts.length, 1);
    assert.equal(s.posts[0].threadId, "th_a");
    assert.equal(s.posts[0].groupTimeout, undefined);
    assert.deepEqual(s.posts[0].group, { name: "ship", complete: true, members: [] });
  });

  it("a held member taken out of its group goes out by itself, once", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    assert.deepEqual(s.posts, []);
    // `group --off` on A: the watcher's next list has A in no group.
    s.tracked[0] = { bot: "CoreBot", threadId: "th_a" };
    await s.show(3, completed("th_a", 1, 1), running("th_b"));
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.status, p.group]), [["th_a", "completed", undefined]]);
    assert.match(s.posts[0].result.lastMessage.text, /Done with th_a/);
    await s.show(9, completed("th_a", 1, 1), completed("th_b", 1, 9));
    assert.deepEqual(s.posts.map((p) => p.threadId), ["th_a", "th_b"], "B's wake, A not listed");
    assert.equal(s.posts[1].group, undefined);
  });

  it("a member the user has (the bot ran takeover) holds nobody, and its held end is never carried in another member's wake", async () => {
    const takeovers = {};
    const s = setup({ takeovers });
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    assert.deepEqual(s.posts, [], "A is held while B works");
    // The user tells the bot they have B: it runs takeover. A's held end goes out now, by itself (nobody left working).
    takeovers.th_b = { bot: "CoreBot", state: "taken-over", at: iso(2) };
    await s.show(2, completed("th_a", 1, 1), running("th_b"));
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.status]), [["th_a", "completed"]]);
    assert.deepEqual(s.posts[0].group.members, [], "B is not listed as working: the user has it");
    // B's own end, while the user has it: nothing.
    await s.show(9, completed("th_a", 1, 1), completed("th_b", 1, 9));
    assert.equal(s.posts.length, 1);
  });

  it("a held member the user takes over is not carried in the next member's wake", async () => {
    const takeovers = {};
    const s = setup({ takeovers, tracked: [
      { bot: "CoreBot", threadId: "th_a", group: "ship" },
      { bot: "CoreBot", threadId: "th_b", group: "ship" },
      { bot: "CoreBot", threadId: "th_c", group: "ship" },
    ] });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(1, completed("th_a", 1, 1));
    assert.deepEqual(s.posts, []);
    takeovers.th_a = { bot: "CoreBot", state: "taken-over", at: iso(2) };
    await s.show(3, completed("th_b", 1, 3));
    await s.show(9, completed("th_c", 1, 9));
    assert.deepEqual(s.posts.map((p) => p.threadId), ["th_c"], "B was held for C, C's wake carries B");
    assert.deepEqual(s.posts[0].group.members.map((m) => m.threadId), ["th_b"], "and not A, which the user has");
  });

  it("a plan waiting for approval is never held", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1, { hasActionableProposedPlan: true }), running("th_b"));
    assert.equal(s.posts.length, 1);
    assert.deepEqual([s.posts[0].threadId, s.posts[0].awaiting, s.posts[0].group.complete], ["th_a", "plan-ready", false]);
  });

  it("a held member moved on is folded into its next wake once, not on every pass", async () => {
    // Counts writes of A's folded ends (each one schedules a state write): the hot path's cost, not the layout.
    let writes = 0;
    const foldedEnds = new Proxy({}, { set: (t, k, v) => ((writes += k === "th_a" ? 1 : 0), (t[k] = v), true) });
    const s = setup({ state: { createdAt: "2026-10-23T06:00:00.000Z", threads: {}, foldedEnds } });
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    await s.show(2, running("th_a", 2), running("th_b"));
    assert.equal(writes, 1, "folded when A moved on");
    for (let m = 3; m < 8; m++) await s.show(m, running("th_a", 2), running("th_b"));
    assert.equal(writes, 1, "and not again on each pass");
    await s.show(9, completed("th_a", 2, 9), running("th_b"));
    await s.show(10, completed("th_a", 2, 9), completed("th_b", 1, 10));
    const a = s.posts.at(-1).group.members.find((m) => m.threadId === "th_a");
    assert.deepEqual((a.foldedEnds ?? []).map((e) => e.runId), [run("th_a", 1)]);
  });

  it("a member whose end is held for a delegated task still works: the other's end is held, not sent as group-done", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    const task = { id: "task_1", kind: "subagent", status: "running" };
    await s.show(1, completed("th_a", 1, 1, { pendingBackgroundTasks: [task] }), running("th_b"));
    assert.deepEqual(s.posts, [], "A held for its task");
    await s.show(3, completed("th_a", 1, 1, { pendingBackgroundTasks: [task] }), completed("th_b", 1, 3));
    assert.deepEqual(s.posts, [], "B held: A's wake is still to come");
    await s.show(6, completed("th_a", 2, 6), completed("th_b", 1, 3));
    assert.equal(s.posts.length, 1);
    assert.deepEqual([s.posts[0].threadId, s.posts[0].group.complete, s.posts[0].group.members.map((m) => m.state)], ["th_a", true, ["carried"]]);
  });

  it("two members' wakes in flight at once carry a held third only once", async () => {
    // C's result is read slowly once it is carried, so both wakes are building their group block at once.
    let slow = false;
    const s = setup({
      tracked: ["th_a", "th_b", "th_c"].map((threadId) => ({ bot: "CoreBot", threadId, group: "ship" })),
      gate: (id) => (slow && id === "th_c" ? new Promise((r) => setTimeout(r, 5)) : null),
    });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(1, running("th_a"), running("th_b"), completed("th_c", 1, 1));
    assert.deepEqual(s.posts, []);
    slow = true;
    await s.show(2, asking("th_a"), shell("th_b", { status: "failed", latestRunCompletedAt: iso(2) }), completed("th_c", 1, 1));
    await new Promise((r) => setTimeout(r, 20));
    await flush();
    const carriers = s.posts.filter((p) => p.group?.members.some((m) => m.threadId === "th_c" && m.state === "carried"));
    assert.equal(s.posts.length, 2, JSON.stringify(s.posts.map((p) => p.threadId)));
    assert.equal(carriers.length, 1);
  });

  it("a held member that went stale while its result was read is not carried (Codex review)", async () => {
    let release = null;
    let blocking = false;
    const s = setup({ gate: (id) => (blocking && id === "th_a" ? new Promise((r) => (release = r)) : null) });
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    assert.deepEqual(s.posts, [], "A is held while B works");
    blocking = true;
    const due = s.show(3, completed("th_a", 1, 1), completed("th_b", 1, 3));
    await flush();
    assert.ok(release, "A's result is being read");
    // The user archives A meanwhile: its held end went stale.
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: 10_000, thread: completed("th_a", 1, 1, { archivedAt: iso(3) }) }]);
    release();
    await due;
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.group?.members.filter((m) => m.state === "carried").map((m) => m.threadId)]), [["th_b", []]]);
  });

  it("a thread in no group, or alone in one, is woken as before", async () => {
    const s = setup({ tracked: [{ bot: "CoreBot", threadId: "th_a", group: "solo" }, { bot: "CoreBot", threadId: "th_b" }] });
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    await s.show(2, completed("th_b", 1, 2));
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.group]), [["th_a", undefined], ["th_b", undefined]]);
  });

  it("groups are per bot: another bot's thread of the same name doesn't hold", async () => {
    const s = setup({ tracked: [{ bot: "CoreBot", threadId: "th_a", group: "ship" }, { bot: "GuideBot", threadId: "th_b", group: "ship" }] });
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    assert.equal(s.posts.length, 1);
  });

  it("both ending in one settle window, their deliveries racing: one wake, carrying the other", async () => {
    const s = setup({ settleSeconds: 45 });
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1), completed("th_b", 1, 1));
    assert.deepEqual(s.posts, [], "both settling");
    await s.show(1.8, completed("th_a", 1, 1), completed("th_b", 1, 1));
    await s.show(3, completed("th_a", 1, 1), completed("th_b", 1, 1));
    assert.equal(s.posts.length, 1);
    assert.equal(s.posts[0].group.complete, true);
    assert.deepEqual(s.posts[0].group.members.map((m) => m.state), ["carried"]);
    await s.show(90, completed("th_a", 1, 1), completed("th_b", 1, 1));
    assert.equal(s.posts.length, 1);
  });

  it("a follow-up of the held member cancelled before it started keeps it held", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    await s.show(2, shell("th_a", { status: "cancelled", latestRunId: run("th_a", 2), latestRunStartedAt: null, latestRunCompletedAt: iso(2) }), running("th_b"));
    assert.deepEqual(s.posts, []);
    await s.show(5, completed("th_b", 1, 5));
    assert.equal(s.posts.length, 1);
    assert.deepEqual(s.posts[0].group.members.map((m) => [m.threadId, m.state]), [["th_a", "carried"]]);
  });

  it("a dry run reading the held results is in flight: a pass meanwhile doesn't log the wake twice", async () => {
    let open = null;
    const s = setup({ dryRun: true, gate: (id) => (id === "th_a" && open ? open.promise : null) });
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    assert.equal(s.logs.filter((l) => l.event === "wake-group-held").length, 1);
    let release;
    open = { promise: new Promise((r) => (release = r)) };
    await s.show(5, completed("th_b", 1, 5));
    await s.show(5.5, completed("th_b", 1, 5));
    release();
    await flush();
    await s.show(6, completed("th_b", 1, 5));
    const dry = s.logs.filter((l) => l.event === "notify-dry-run");
    assert.equal(dry.length, 1, JSON.stringify(dry.map((l) => l.payload.threadId)));
    assert.deepEqual(dry[0].payload.group.members.map((m) => m.state), ["carried"]);
  });

  it("a restart keeps the hold: the next watcher's wake for the last member carries it", async () => {
    const first = setup();
    await first.start(running("th_a"), running("th_b"));
    await first.show(1, completed("th_a", 1, 1));
    assert.deepEqual(first.posts, []);
    const saved = JSON.parse(JSON.stringify(first.state));
    const s = setup({ state: saved });
    await s.start(completed("th_a", 1, 1), running("th_b"));
    assert.deepEqual(s.posts, []);
    await s.show(8, completed("th_b", 1, 8));
    assert.equal(s.posts.length, 1);
    assert.deepEqual(s.posts[0].group.members.map((m) => [m.threadId, m.state]), [["th_a", "carried"]]);
  });
});

describe("wake groups: a member the bot already read", () => {
  it("one read at or after its end is done for the group and listed short, without its result, and never sent", async () => {
    const fetched = [];
    const s = setup({ gate: (id) => fetched.push(id) });
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    assert.deepEqual(s.posts, [], "A is held while B works");
    s.reads.th_a = iso(3);
    fetched.length = 0;
    await s.show(9, completed("th_b", 1, 9));
    assert.equal(s.posts.length, 1);
    const [wake] = s.posts;
    assert.equal(wake.threadId, "th_b");
    assert.equal(wake.group.complete, true);
    assert.deepEqual(wake.group.members, [{ threadId: "th_a", title: "Part th_a", state: "told", status: "completed", alreadyRead: true, readAt: iso(3) }]);
    assert.ok(!fetched.includes("th_a"), "A's result isn't read again for B's wake");
    assert.equal(withHints(wake).readNeeded, false);
    assert.equal(withHints(wake).next, "group-done: act on every member's result");
    assert.ok(s.logs.some((l) => l.event === "wake-held-read" && l.threadId === "th_a" && l.releasedBy === "th_b"));
    // Told by that read: no wake of its own later, however long it sits.
    await s.show(200, completed("th_a", 1, 1), completed("th_b", 1, 9));
    assert.equal(s.posts.length, 1);
  });

  it("one read before its end is carried in full, as before", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    s.reads.th_a = iso(0);
    await s.show(1, completed("th_a", 1, 1));
    await s.show(9, completed("th_b", 1, 9));
    const [a] = s.posts[0].group.members;
    assert.deepEqual([a.threadId, a.state, a.alreadyRead], ["th_a", "carried", undefined]);
    assert.match(a.result.lastMessage.text, /Done with th_a/);
  });

  it("a later run after the read is news: its end is held and carried in full, the read one is not folded into it", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    s.reads.th_a = iso(2);
    await s.show(3, running("th_a", 2), running("th_b"));
    await s.show(5, completed("th_a", 2, 5), running("th_b"));
    assert.deepEqual(s.posts, [], "A's new end is held while B works");
    await s.show(9, completed("th_a", 2, 5), completed("th_b", 1, 9));
    const [a] = s.posts[0].group.members;
    assert.deepEqual([a.state, a.runId, a.alreadyRead, a.foldedEnds], ["carried", run("th_a", 2), undefined, undefined]);
  });

  it("a held end folded when the member moved on, then read, is not carried in its next wake", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    await s.show(2, running("th_a", 2), running("th_b"));
    await s.show(5, completed("th_a", 2, 5), running("th_b"));
    // The bot read A at 3 (after run 1, before run 2 ended); the watcher first sees it once run 2 is held.
    s.reads.th_a = iso(3);
    await s.show(9, completed("th_a", 2, 5), completed("th_b", 1, 9));
    const [a] = s.posts[0].group.members;
    assert.deepEqual([a.state, a.runId, a.foldedEnds], ["carried", run("th_a", 2), undefined], "run 1 was read after it ended");
    assert.ok(s.logs.some((l) => l.event === "skip-folded-read" && l.threadId === "th_a"));
  });

  it("every held member read and nobody left working: no wake at all", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"));
    await s.show(1, completed("th_a", 1, 1));
    s.reads.th_a = iso(2);
    await s.show(4, completed("th_a", 1, 1), running("th_b", 1, { settledAt: iso(4) }));
    await s.show(200, completed("th_a", 1, 1), running("th_b", 1, { settledAt: iso(4) }));
    assert.deepEqual(s.posts, [], "the bot has A's end; nothing in the group waits on it");
    assert.ok(s.logs.some((l) => l.event === "wake-held-read" && l.threadId === "th_a"));
  });
});

describe("wake groups: the group command and the thread store", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  function home() {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-groups-"));
    const data = path.join(dir, ".grokbot-dispatcher");
    mkdirSync(data, { recursive: true });
    upsertThread({ bot: BOT_ID, threadId: THREAD_ID, backend: "t3", title: "A" }, { dir: data });
    upsertThread({ bot: BOT_ID, threadId: OTHER_THREAD_ID, backend: "t3", title: "B" }, { dir: data });
    upsertThread({ bot: OTHER_BOT_ID, threadId: `${THREAD_ID}x`, backend: "t3", title: "C" }, { dir: data });
    return { dir, data };
  }
  const cli = (dir, ...args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "grokbot-dispatcher.mjs"), "group", ...args], { encoding: "utf8", env: cliEnv(dir) });
    return JSON.parse(r.stdout);
  };

  it("links the bot's threads, lists the members, moves and leaves; the watcher's list carries the group", () => {
    const { dir, data } = home();
    assert.deepEqual(cli(dir, "--bot", BOT_ID, "--thread", THREAD_ID, "--name", "ship"), { ok: true, threadId: THREAD_ID, group: "ship", members: [THREAD_ID] });
    const second = cli(dir, "--bot", BOT_ID, "--thread", OTHER_THREAD_ID, "--name", "Ship");
    assert.deepEqual(second.members.sort(), [THREAD_ID, OTHER_THREAD_ID].sort(), "names match case-insensitively");
    assert.deepEqual(
      trackedThreads({ dir: data }).filter((t) => t.group).map((t) => [t.threadId, t.group]).sort(),
      [[OTHER_THREAD_ID, "Ship"], [THREAD_ID, "ship"]].sort(),
    );
    assert.deepEqual(cli(dir, "--bot", BOT_ID, "--thread", OTHER_THREAD_ID, "--name", "docs"), { ok: true, threadId: OTHER_THREAD_ID, group: "docs", left: "Ship", members: [OTHER_THREAD_ID] });
    // Only the case changed: the same group, nothing left.
    assert.equal(cli(dir, "--bot", BOT_ID, "--thread", THREAD_ID, "--name", "SHIP").left, undefined);
    assert.deepEqual(cli(dir, "--bot", BOT_ID, "--thread", THREAD_ID, "--off"), { ok: true, threadId: THREAD_ID, group: null, left: "SHIP" });
    assert.equal(trackedThreads({ dir: data }).find((t) => t.threadId === THREAD_ID).group, undefined);
  });

  it("refuses another bot's thread, a bad name, and neither or both of --name and --off", () => {
    const { dir } = home();
    assert.match(cli(dir, "--bot", BOT_ID, "--thread", `${THREAD_ID}x`, "--name", "ship").error, /not one of this bot's threads/);
    assert.match(cli(dir, "--bot", BOT_ID, "--thread", THREAD_ID, "--name", "a b").error, /Invalid group name/);
    assert.match(cli(dir, "--bot", BOT_ID, "--thread", THREAD_ID).error, /--name <name> or --off/);
    assert.match(cli(dir, "--bot", BOT_ID, "--thread", THREAD_ID, "--name", "x", "--off").error, /--name <name> or --off/);
  });
});
