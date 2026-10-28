import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseNotifyConfig } from "../lib/notify-config.js";
import { DEFAULT_STALL_MS, deriveNotifyState, isCoveredBy, pendingTaskSummary, resolveStallMs } from "../lib/watcher/core/planning.js";
import { wakeReason } from "../lib/wake/statuses.js";
import { redactSecrets, redactStrict } from "../lib/cli/output.js";
import { formatLogLine } from "../lib/watcher/logger.js";
import { withTimeout } from "../lib/timeouts.js";
import {
  buildWakeResult,
  cutText,
  headCommit,
  pullRequestUrls,
  RESULT_PR_MAX,
  RESULT_TEXT_MAX,
  RESULT_TEXT_MAX_BYTES,
} from "../lib/wake/result.js";
import { createWatcherCore, RESEND_FIRST_MS } from "../lib/watcher/core/index.js";

const T_DONE = "2026-10-21T08:00:00.000Z";
const at = (ms) => new Date(Date.parse(T_DONE) + ms).toISOString();
const MIN = 60_000;
const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "Codex review: wake stall", childThreadId: "thread:delegated-task:x" };
const SUBAGENT_2 = { taskId: "turn-item:delegated-task:y", kind: "subagent", description: "second review", childThreadId: "thread:delegated-task:y" };
const RUN = "run:thread:a:ordinal:3";

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const shell = (o = {}) => ({
  id: "a",
  projectId: "p",
  title: "T",
  status: "completed",
  latestRunId: RUN,
  activeRunId: null,
  latestRunCompletedAt: T_DONE,
  pendingRuntimeRequest: null,
  branch: "corebot/feature",
  worktreePath: "C:/wt/corebot-1",
  pullRequests: [],
  pendingBackgroundTasks: [SUBAGENT],
  ...o,
});

const projection = (o = {}) => ({
  runs: [],
  visibleTurnItems: [
    { position: 1, item: { id: "m1", type: "assistant_message", runId: "run:thread:a:ordinal:2", text: "older run's message", completedAt: at(-60 * MIN) } },
    { position: 2, item: { id: "m2", type: "assistant_message", runId: RUN, text: "Opened https://github.com/o/r/pull/9 for this.", completedAt: T_DONE } },
  ],
  checkpoints: [
    {
      runId: RUN,
      files: [
        { path: "a.js", additions: 10, deletions: 2 },
        { path: "b.js", additions: 1, deletions: 0 },
      ],
    },
  ],
  ...o,
});

/** Core on a fake clock; `later` timers run on `tick`. */
function setup({ state, stallMs, env: envVars, config = {}, fetchResultProjection, headCommitImpl, lastRead, fetchProjection } = {}) {
  const clock = { now: Date.parse(T_DONE) + MIN };
  const posts = [];
  const logs = [];
  const timers = [];
  const st = state ?? { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
  const core = createWatcherCore({
    state: st,
    persist: () => {},
    readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
    readConfig: () => ({ bots: { CoreBot: { url: "https://x", key: "k", header: "Authorization" } }, ...config }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    ...(stallMs !== undefined ? { stallMs } : {}),
    ...(envVars ? { env: envVars } : {}),
    fetchResultProjection: fetchResultProjection ?? (async () => projection()),
    headCommit: headCommitImpl ?? (async () => "abc1234def5678abc1234def5678abc1234def56"),
    lastReadAt: () => lastRead?.() ?? null,
    ...(fetchProjection
      ? {
          fetchProjection,
          readSent: () => ({ messages: new Map(), requests: new Map() }),
          readTakeovers: () => ({ threads: {} }),
          updateTakeover: () => null,
        }
      : {}),
  });
  const tick = async (ms) => {
    clock.now += ms;
    for (const t of timers.splice(0)) {
      if (t.due <= clock.now) t.fn();
      else timers.push(t);
    }
    await flush();
  };
  return { core, posts, logs, timers, clock, tick, state: st };
}

describe("stall window config", () => {
  it("env wins over notify.json, values are clamped, and nothing can switch the window off", () => {
    assert.equal(resolveStallMs({}), DEFAULT_STALL_MS);
    assert.equal(DEFAULT_STALL_MS, 20 * MIN);
    assert.equal(resolveStallMs({ config: { stallMinutes: 5 } }), 5 * MIN);
    assert.equal(resolveStallMs({ env: { GROKBOT_DISPATCHER_STALL_MINUTES: "7" }, config: { stallMinutes: 5 } }), 7 * MIN);
    assert.equal(resolveStallMs({ env: { GROKBOT_DISPATCHER_STALL_MINUTES: "0.2" } }), 1 * MIN, "at least a minute");
    assert.equal(resolveStallMs({ env: { GROKBOT_DISPATCHER_STALL_MINUTES: "99999" } }), 24 * 60 * MIN, "at most a day");
    for (const bad of ["0", "-3", "never", "", "  "]) {
      assert.equal(resolveStallMs({ env: { GROKBOT_DISPATCHER_STALL_MINUTES: bad }, config: { stallMinutes: 9 } }), 9 * MIN, `env "${bad}" falls through`);
      assert.equal(resolveStallMs({ config: { stallMinutes: bad } }), DEFAULT_STALL_MS);
    }
  });

  it("notify.json keeps stallMinutes", () => {
    assert.equal(parseNotifyConfig('{"bots":{},"stallMinutes":12}').stallMinutes, 12);
    assert.equal(parseNotifyConfig('{"bots":{}}').stallMinutes, undefined);
  });
});

describe("deriveNotifyState: stalled", () => {
  it("holds inside the window, reports stalled after it, and the fail-open states never wait", () => {
    const done = Date.parse(T_DONE);
    assert.equal(deriveNotifyState(shell(), done + 19 * MIN), null);
    const s = deriveNotifyState(shell(), done + 20 * MIN);
    assert.deepEqual(s, { status: "stalled", key: `stalled:${RUN}`, at: at(20 * MIN), idleSince: T_DONE });
    // Later activity restarts the window.
    assert.equal(deriveNotifyState(shell(), done + 25 * MIN, { activitySinceMs: done + 10 * MIN }), null);
    assert.equal(deriveNotifyState(shell(), done + 30 * MIN, { activitySinceMs: done + 10 * MIN })?.status, "stalled");
    // Custom window.
    assert.equal(deriveNotifyState(shell(), done + 2 * MIN, { stallMs: MIN })?.status, "stalled");
    // A question, an approval, an error or an interrupt wakes at once, task or not.
    const q = { pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: T_DONE } };
    assert.equal(deriveNotifyState(shell(q), done + MIN)?.status, "question-pending");
    const ap = { pendingRuntimeRequest: { id: "ap1", kind: "command", createdAt: T_DONE } };
    assert.equal(deriveNotifyState(shell(ap), done + MIN)?.status, "approval-pending");
    for (const status of ["failed", "interrupted", "cancelled"]) assert.equal(deriveNotifyState(shell({ status }), done + MIN)?.status, status);
    assert.equal(deriveNotifyState(shell({ pendingBackgroundTasks: [] }), done + MIN)?.status, "completed");
    // No timestamps at all: wake rather than hold with nothing to count from.
    assert.equal(deriveNotifyState(shell({ latestRunCompletedAt: null }), done)?.status, "stalled");
  });

  it("maps statuses to wake reasons", () => {
    assert.deepEqual(
      ["completed", "stalled", "failed", "interrupted", "cancelled", "question-pending", "approval-pending", "idle-unsettled"].map(wakeReason),
      ["completed", "stalled", "error", "interrupted", "interrupted", "question", "approval", "idle"],
    );
  });
});

describe("watcher: stalled wake", () => {
  it("sends stalled (with idle time and the pending tasks) when the window ends, on its own timer", async () => {
    const { core, posts, logs, timers, tick } = setup();
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0, "held");
    assert.ok(logs.some((l) => l.event === "hold-delegated-task" && l.stallMin === 20));
    assert.equal(timers.length, 1, "a re-check is scheduled for the deadline");
    await tick(18 * MIN);
    assert.equal(posts.length, 0);
    await tick(2 * MIN);
    assert.equal(posts.length, 1);
    const p = posts[0];
    assert.equal(p.status, "stalled");
    assert.equal(p.reason, "stalled");
    assert.equal(p.idleSec, 21 * 60, "from the run's end to now");
    assert.equal(p.idleSince, T_DONE);
    assert.deepEqual(p.pendingTasks, [{ kind: "subagent", description: "Codex review: wake stall" }]);
    assert.equal(p.result.reason, "stalled");
    assert.equal(p.result.lastMessage.text, "Opened https://github.com/o/r/pull/9 for this.");
    // Sent once.
    await core.evaluate();
    await tick(MIN);
    assert.equal(posts.length, 1);
  });

  it("a change in the pending tasks counts as activity and restarts the window", async () => {
    const { core, posts, tick } = setup({ stallMs: 10 * MIN });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ pendingBackgroundTasks: [SUBAGENT, SUBAGENT_2] })] });
    await core.evaluate();
    await tick(8 * MIN); // 9 min after the run's end
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ pendingBackgroundTasks: [SUBAGENT] }) }]);
    await core.evaluate();
    await tick(5 * MIN); // 14 min after the end, 5 since the change
    assert.equal(posts.length, 0);
    await tick(5 * MIN + 1000);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.equal(posts[0].idleSec, 10 * 60 + 1);
  });

  it("the window comes from notify.json, then GROKBOT_DISPATCHER_STALL_MINUTES", async () => {
    const a = setup({ config: { stallMinutes: 3 } });
    a.core.applyHttpSnapshot({ threads: [shell()] });
    await a.core.evaluate();
    await a.tick(2 * MIN + 1000);
    assert.deepEqual(a.posts.map((p) => p.status), ["stalled"]);
    const b = setup({ config: { stallMinutes: 3 }, env: { GROKBOT_DISPATCHER_STALL_MINUTES: "30" } });
    b.core.applyHttpSnapshot({ threads: [shell()] });
    await b.core.evaluate();
    await b.tick(25 * MIN);
    assert.equal(b.posts.length, 0);
    await b.tick(5 * MIN + 1000);
    assert.equal(b.posts.length, 1);
  });

  it("catch-up after a restart: a held thread past its window is sent stalled at once, and only once", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const first = setup({ state });
    first.core.applyHttpSnapshot({ threads: [shell()] });
    await first.core.evaluate();
    assert.equal(first.posts.length, 0);
    // The watcher was down for an hour.
    const second = setup({ state });
    second.clock.now = Date.parse(T_DONE) + 60 * MIN;
    second.core.applyHttpSnapshot({ threads: [shell()] });
    await second.core.evaluate();
    await flush();
    assert.deepEqual(second.posts.map((p) => p.status), ["stalled"]);
    assert.equal(state.threads.a.key, `stalled:${RUN}`);
    const third = setup({ state });
    third.clock.now = Date.parse(T_DONE) + 61 * MIN;
    third.core.applyHttpSnapshot({ threads: [shell()] });
    await third.core.evaluate();
    await flush();
    assert.equal(third.posts.length, 0, "already sent before the restart");
  });

  it("after a stalled wake: the task ending with the thread still completed sends completed; a resumed thread's next end wakes", async () => {
    const { core, posts, tick } = setup({ stallMs: 5 * MIN });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
    await core.evaluate();
    await tick(5 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ pendingBackgroundTasks: [] }) }]);
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["stalled", "completed"]);
    const next = "run:thread:a:ordinal:4";
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "running", latestRunId: next, activeRunId: next, latestRunCompletedAt: null, pendingBackgroundTasks: [] }) }]);
    await flush();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 4, thread: shell({ latestRunId: next, latestRunCompletedAt: at(20 * MIN), pendingBackgroundTasks: [] }) }]);
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["stalled", "completed", "completed"]);
  });

  it("a question while a task is pending wakes at once, without waiting for the window", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ threads: [shell({ pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: at(30_000) } })] });
    await core.evaluate();
    assert.deepEqual(posts.map((p) => p.status), ["question-pending"]);
    assert.equal(posts[0].result, undefined, "questions carry no result block");
  });

  it("an unread stalled wake is re-sent with the same result", async () => {
    const { core, posts, tick } = setup({ stallMs: MIN });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    await tick(RESEND_FIRST_MS);
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 2);
    assert.equal(posts[1].resend, 1);
    assert.deepEqual(posts[1].result, posts[0].result);
  });
});

describe("watcher: result block in the wake", () => {
  it("a completed wake carries the run's last message, PR URLs, branch, commit and diff stats", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [], pullRequests: [{ url: "https://github.com/o/r/pull/9" }] })] });
    await core.evaluate();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].reason, "completed");
    assert.deepEqual(posts[0].result, {
      reason: "completed",
      runId: RUN,
      lastMessage: { text: "Opened https://github.com/o/r/pull/9 for this.", truncated: false, chars: 46, at: T_DONE },
      prUrls: ["https://github.com/o/r/pull/9"],
      branch: "corebot/feature",
      commit: "abc1234def5678abc1234def5678abc1234def56",
      diff: { files: 2, additions: 11, deletions: 2 },
    });
  });

  it("an error wake carries the redacted error; a lookup that fails still sends a partial block", async () => {
    const { core, posts, logs } = setup({
      fetchResultProjection: async () => {
        throw new Error("socket closed");
      },
      headCommitImpl: async () => {
        throw new Error("git missing");
      },
    });
    core.applyHttpSnapshot({ threads: [shell({ status: "failed", pendingBackgroundTasks: [], lastError: "Provider said: Bearer sk-live-abcdefghijklmnopqrstuvwxyz0123" })] });
    await core.evaluate();
    assert.equal(posts.length, 1);
    const r = posts[0].result;
    assert.equal(posts[0].reason, "error");
    assert.equal(r.partial, true);
    assert.equal(r.lastMessage, null);
    assert.equal(r.commit, null);
    assert.equal(r.branch, "corebot/feature");
    assert.match(r.error, /Bearer \[redacted\]/);
    assert.ok(!JSON.stringify(posts[0]).includes("sk-live"));
    assert.equal(logs.filter((l) => l.event === "result-lookup-failed").length, 2);
  });

  it("a huge message is cut, flagged and keeps the whole payload small", async () => {
    const big = `${"word ".repeat(30_000)}https://github.com/o/r/pull/1`;
    const { core, posts } = setup({
      fetchResultProjection: async () => projection({ visibleTurnItems: [{ position: 1, item: { id: "m", type: "assistant_message", runId: RUN, text: big } }] }),
    });
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await core.evaluate();
    const r = posts[0].result;
    assert.equal(r.lastMessage.truncated, true);
    assert.equal(r.lastMessage.text.length, RESULT_TEXT_MAX);
    assert.equal(r.lastMessage.chars, big.length);
    assert.deepEqual(r.prUrls, ["https://github.com/o/r/pull/1"], "links past the cut are still found");
    assert.ok(Buffer.byteLength(JSON.stringify(posts[0])) < 8_000);
  });

  it("a settle while the result is being built stops the wake", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { core, posts } = setup({ fetchResultProjection: () => gate.then(() => projection()) });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ pendingBackgroundTasks: [] })] });
    const sent = core.evaluate();
    await flush();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ pendingBackgroundTasks: [], settledAt: at(MIN) }) }]);
    release();
    await sent;
    assert.equal(posts.length, 0);
  });
});

describe("buildWakeResult", () => {
  it("prefers the run's own message, redacts secrets, cleans PR URLs and caps them", () => {
    const p = projection({
      visibleTurnItems: [
        { position: 1, item: { type: "assistant_message", runId: RUN, text: "token=hunter2hunter2 and Bearer abc.def" } },
        { position: 2, item: { type: "assistant_message", runId: "other", text: "newer, other run" } },
      ],
    });
    const prs = Array.from({ length: 8 }, (_, i) => ({ url: `https://github.com/o/r/pull/${i}?access_token=x#frag` }));
    const r = buildWakeResult({ status: "completed", shellThread: shell({ pullRequests: prs }), projection: p, runId: RUN, commit: "not-a-sha" });
    assert.equal(r.lastMessage.text, "token=[redacted] and Bearer [redacted]");
    assert.equal(r.prUrls.length, RESULT_PR_MAX);
    assert.equal(r.prUrls[0], "https://github.com/o/r/pull/0", "query and fragment dropped");
    assert.equal(r.commit, null, "only a hex sha");
    assert.equal(r.error, undefined, "no error on a completed wake");
    // A run with no message of its own gets none (not an older run's).
    assert.equal(buildWakeResult({ status: "completed", shellThread: shell(), projection: p, runId: "run:none" }).lastMessage, null);
  });

  it("finds PR links from the shell and the message, deduped", () => {
    const t = shell({ pullRequests: [{ url: "https://github.com/O/R/pull/3" }], branchPullRequest: { url: "https://github.com/o/r/pull/3" } });
    assert.deepEqual(pullRequestUrls(t, "see https://github.com/o/r/pull/3 and https://github.com/o/r/pull/4."), [
      "https://github.com/O/R/pull/3",
      "https://github.com/o/r/pull/4",
    ]);
  });

  it("cuts by characters and bytes without splitting a surrogate pair", () => {
    assert.deepEqual(cutText("short"), { text: "short", truncated: false });
    const emoji = "😀".repeat(5000); // 10000 UTF-16 units, 20000 bytes
    const c = cutText(emoji);
    assert.equal(c.truncated, true);
    assert.ok(Buffer.byteLength(c.text) <= RESULT_TEXT_MAX_BYTES);
    assert.ok(!/[\uD800-\uDBFF]$/.test(c.text));
  });
});

describe("headCommit", () => {
  it("asks git for the tip of the thread's branch, and gives null when it can't", async () => {
    const calls = [];
    const execFile = (cmd, args, _opts, cb) => {
      calls.push(args);
      cb(null, "ABCDEF1234567890ABCDEF1234567890ABCDEF12\n");
    };
    assert.equal(await headCommit({ worktreePath: "C:/wt", branch: "b/x" }, { execFile, existsSync: () => true }), "ABCDEF1234567890ABCDEF1234567890ABCDEF12");
    assert.deepEqual(calls[0], ["-C", "C:/wt", "rev-parse", "--verify", "--quiet", "refs/heads/b/x^{commit}"]);
    await headCommit({ worktreePath: "C:/wt" }, { execFile, existsSync: () => true });
    assert.equal(calls[1].at(-1), "HEAD");
    const failing = (_c, _a, _o, cb) => cb(new Error("exit 1"), "");
    assert.equal(await headCommit({ worktreePath: "C:/wt", branch: "gone" }, { execFile: failing, existsSync: () => true }), null);
    assert.equal(await headCommit({ worktreePath: "C:/missing" }, { execFile, existsSync: () => false }), null);
    assert.equal(await headCommit({}, { execFile }), null);
  });
});

describe("review fixes: stall and result", () => {
  it("a follow-up queued behind a delegated task, with nothing running, stalls too (it would get no idle reminder)", async () => {
    const r8 = "run:thread:a:ordinal:4";
    const queued = shell({ status: "queued", latestRunId: r8, activeRunId: null, latestRunCompletedAt: null, latestRunRequestedAt: T_DONE });
    const { core, posts, tick } = setup();
    core.applyHttpSnapshot({ threads: [queued] });
    await core.evaluate();
    await tick(10 * MIN);
    assert.equal(posts.length, 0);
    await tick(10 * MIN + 1000);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.equal(posts[0].result.runId, r8);
    // The queued run wrote nothing yet: the thread's last message stands in.
    assert.equal(posts[0].result.lastMessage.text, "Opened https://github.com/o/r/pull/9 for this.");
    // Without any timestamp the window counts from when the watcher first saw it, not from never.
    const bare = shell({ status: "queued", latestRunId: r8, activeRunId: null, latestRunCompletedAt: null });
    const b = setup();
    b.core.applyHttpSnapshot({ threads: [bare] });
    await b.core.evaluate();
    await flush();
    assert.equal(b.posts.length, 0);
    await b.tick(20 * MIN + 1000);
    assert.deepEqual(b.posts.map((p) => p.status), ["stalled"]);
  });

  it("the result lookup as a whole is bounded, ticket request included", async () => {
    // withTimeout's timer is unref'd (it must not keep the CLI alive), so with a promise that never settles
    // and nothing else open, Node sees an empty loop and cancels the test; hold the loop open like a socket does.
    const keepAlive = setInterval(() => {}, 1000);
    try {
      const started = Date.now();
      await assert.rejects(withTimeout(new Promise(() => {}), 50, "result lookup timed out"), /result lookup timed out/);
      assert.ok(Date.now() - started < 2000);
      assert.equal(await withTimeout(Promise.resolve(7), 50), 7);
    } finally {
      clearInterval(keepAlive);
    }
  });

  it("redacts env-style secrets, URL credentials, auth headers and private keys from the message and the error", () => {
    const text = [
      "DB_PASSWORD=hunter2",
      "clone https://deploy:letmein123@example.test/repo",
      "AWS_SECRET_ACCESS_KEY: abc/def",
      "Authorization: Basic dXNlcjpwYXNz",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
      "Tests passing: 354, author: Alex",
    ].join("\n");
    const p = projection({ visibleTurnItems: [{ position: 1, item: { type: "assistant_message", runId: RUN, text } }] });
    const r = buildWakeResult({ status: "failed", shellThread: shell({ lastError: "push to https://u:pw123@host/x failed" }), projection: p, runId: RUN });
    for (const leak of ["hunter2", "letmein123", "abc/def", "dXNlcjpwYXNz", "MIIabc", "pw123"]) {
      assert.ok(!JSON.stringify(r).includes(leak), `leaked ${leak}`);
    }
    assert.match(r.lastMessage.text, /Tests passing: 354, author: Alex/, "ordinary prose is kept");
  });

  it("a completed already recorded for the run (sent, or absorbed by a handback) covers its stall", async () => {
    assert.equal(isCoveredBy(`completed:${RUN}`, `stalled:${RUN}`), true);
    assert.equal(isCoveredBy(`stalled:${RUN}`, `completed:${RUN}`), false, "the task ending after a stall still sends completed");
    assert.equal(isCoveredBy("completed:other", `stalled:${RUN}`), false);
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: { a: { bot: "CoreBot", key: `completed:${RUN}`, outcome: "handed-back" } } };
    const { core, posts, clock } = setup({ state });
    clock.now = Date.parse(T_DONE) + 60 * MIN;
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
  });

  it("a stall that stops holding while its result is built is not sent, and not recorded", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { core, posts, logs, state, clock } = setup({ fetchResultProjection: () => gate.then(() => projection()) });
    clock.now = Date.parse(T_DONE) + 30 * MIN;
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
    const sent = core.evaluate();
    await flush();
    const r2 = "run:thread:a:ordinal:4";
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "running", latestRunId: r2, activeRunId: r2, latestRunCompletedAt: null, pendingBackgroundTasks: [] }) }]);
    release();
    await sent;
    await flush();
    assert.equal(posts.length, 0);
    assert.ok(logs.some((l) => l.event === "skip-stalled-moved-on"));
    assert.equal(state.threads.a, undefined);
  });
});

describe("review fixes, round 2", () => {
  it("quoted and JSON credentials are redacted whole, in the message and in stalled task descriptions", () => {
    const text = 'DB_PASSWORD="correct horse battery staple" {"Authorization":"Basic dXNlcjpwYXNz"} {"api_key": \'k1 2 3\'}';
    const p = projection({ visibleTurnItems: [{ position: 1, item: { type: "assistant_message", runId: RUN, text } }] });
    const r = buildWakeResult({ status: "completed", shellThread: shell(), projection: p, runId: RUN });
    for (const leak of ["horse", "battery", "dXNlcjpwYXNz", "k1 2 3"]) assert.ok(!r.lastMessage.text.includes(leak), `leaked ${leak}`);
    const tasks = pendingTaskSummary(
      shell({ pendingBackgroundTasks: [{ kind: "subagent", taskId: "t", description: "deploy with DB_PASSWORD=hunter2 to https://deploy:letmein123@example.test/repo" }] }),
    );
    assert.ok(!JSON.stringify(tasks).includes("hunter2"));
    assert.ok(!JSON.stringify(tasks).includes("letmein123"));
  });

  it("redaction stays fast on a huge message", () => {
    const started = Date.now();
    for (const big of ["a.".repeat(64_000), "password".repeat(20_000), "https://a:".repeat(30_000)]) {
      const p = projection({ visibleTurnItems: [{ position: 1, item: { type: "assistant_message", runId: RUN, text: big } }] });
      assert.equal(buildWakeResult({ status: "completed", shellThread: shell(), projection: p, runId: RUN }).lastMessage.truncated, true);
    }
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  });

  it("a hidden run's end found after a newer run's state was recorded doesn't overwrite it (no second send)", async () => {
    const r7 = "run:thread:a:ordinal:7";
    const r8 = "run:thread:a:ordinal:8";
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: { a: { bot: "CoreBot", key: `stalled:${r8}`, outcome: "notified" } } };
    const runs = [{ id: r7, status: "completed", completedAt: T_DONE }];
    const { core, posts, logs } = setup({ state, fetchProjection: async () => ({ runs, messages: [] }) });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: r7, activeRunId: r7, latestRunCompletedAt: null, pendingBackgroundTasks: [] })] });
    await core.evaluate();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", latestRunId: r8, activeRunId: r7, latestRunCompletedAt: null, latestRunRequestedAt: T_DONE }) }]);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "queued", latestRunId: r8, activeRunId: null, latestRunCompletedAt: null, latestRunRequestedAt: T_DONE }) }]);
    await core.evaluate();
    await flush();
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    assert.equal(state.threads.a.key, `stalled:${r8}`);
    assert.ok(logs.some((l) => l.event === "hidden-end-superseded"));
  });

  it("a state recorded for the run while its result is built (a handback) is not sent", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { core, posts, logs, state, clock } = setup({ fetchResultProjection: () => gate.then(() => projection()) });
    clock.now = Date.parse(T_DONE) + 30 * MIN;
    core.applyHttpSnapshot({ threads: [shell()] });
    const sent = core.evaluate();
    await flush();
    state.threads.a = { bot: "CoreBot", key: `completed:${RUN}`, outcome: "handed-back" };
    release();
    await sent;
    assert.equal(posts.length, 0);
    assert.ok(logs.some((l) => l.event === "skip-absorbed"));
  });

  it("a hold without timestamps keeps its elapsed wait across a restart", async () => {
    const r8 = "run:thread:a:ordinal:4";
    const bare = shell({ status: "queued", latestRunId: r8, activeRunId: null, latestRunCompletedAt: null });
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const first = setup({ state });
    first.core.applyHttpSnapshot({ threads: [bare] });
    await first.core.evaluate();
    assert.equal(state.holdSeen.a.runId, r8);
    const second = setup({ state: JSON.parse(JSON.stringify(state)) });
    second.clock.now = first.clock.now + 25 * MIN;
    second.core.applyHttpSnapshot({ threads: [bare] });
    await second.core.evaluate();
    await flush();
    assert.deepEqual(second.posts.map((p) => p.status), ["stalled"]);
  });
});

describe("redactStrict keeps full commit shas that are named as commits", () => {
  const sha1 = "0123456789abcdef0123456789abcdef01234567";
  const sha256 = sha1 + "89abcdef0123456789abcdef";
  const keep = (text) => assert.equal(redactStrict(text), text, text);

  it("keeps a 40- or 64-hex sha after a commit word or in a /commit/ URL", () => {
    keep(`Squash-merged as commit ${sha1} on main`);
    keep(`HEAD: ${sha1}`);
    keep(`merged ${sha1}`);
    keep(`reverted \`${sha1}\``);
    keep(`https://github.com/o/r/commit/${sha1}`);
    keep(`commit ${sha256}`);
  });

  it("still redacts the same hex when it is not named as a commit", () => {
    for (const t of [sha1, `api key ${sha1}`, `the digest ${sha1} of the file`, `sha256 ${sha1}`, `token: ${sha1}`, `commit-key ${sha1}`]) {
      assert.ok(!redactStrict(t).includes(sha1), t);
    }
    assert.equal(redactStrict(`secret=${sha1}`), "secret=[redacted]");
  });

  it("never exempts a non-sha-length run, and redactSecrets alone is unchanged", () => {
    const hex32 = sha1.slice(0, 32);
    assert.ok(!redactStrict(`commit ${hex32}`).includes(hex32));
    assert.ok(!redactSecrets(`commit ${sha1}`).includes(sha1));
  });

  it("reaches the wake result's message text", () => {
    const projection = {
      visibleTurnItems: [{ item: { type: "assistant_message", runId: RUN, text: `Merged as commit ${sha1}.`, completedAt: T_DONE } }],
    };
    const r = buildWakeResult({ status: "completed", shellThread: shell(), projection, runId: RUN });
    assert.ok(r.lastMessage.text.includes(sha1));
  });
});

describe("Codex review round 3 fixes", () => {
  const BS = String.fromCharCode(92);
  const timed = (fn) => {
    const t0 = performance.now();
    const out = fn();
    return { out, ms: performance.now() - t0 };
  };

  it("a held thread with no run times counts from when the hold was first seen, not its old creation", () => {
    const done = Date.parse(T_DONE);
    const old = "2026-09-01T00:00:00.000Z";
    const bare = shell({ status: "queued", latestRunCompletedAt: null, latestRunStartedAt: null, latestRunRequestedAt: null, createdAt: old });
    assert.equal(deriveNotifyState(bare, done + 10 * MIN, { heldSinceMs: done }), null);
    const s = deriveNotifyState(bare, done + 20 * MIN, { heldSinceMs: done });
    assert.equal(s?.status, "stalled");
    assert.equal(s.idleSince, T_DONE);
    // No first-seen time either: creation is all there is.
    assert.equal(deriveNotifyState(bare, done, {})?.status, "stalled");
  });

  it("a timestamp in the future is ignored, so the stall can still fire", () => {
    const done = Date.parse(T_DONE);
    const future = new Date(done + 365 * 24 * 60 * MIN).toISOString();
    const t = shell({ latestRunCompletedAt: future });
    assert.equal(deriveNotifyState(t, done + 5 * MIN, { heldSinceMs: done }), null);
    assert.equal(deriveNotifyState(t, done + 20 * MIN, { heldSinceMs: done })?.status, "stalled");
    assert.equal(deriveNotifyState(t, done + 5 * MIN, { heldSinceMs: done + 6 * MIN })?.status, "stalled", "no usable time at all: fail open");
    assert.equal(deriveNotifyState(t, done, {})?.status, "stalled", "nothing usable: fail open");
  });

  it("watcher: an old-created queued follow-up without run times still sends stalled (not recorded as baseline)", async () => {
    const bare = shell({ status: "queued", latestRunCompletedAt: null, latestRunStartedAt: null, latestRunRequestedAt: null, createdAt: "2026-09-01T00:00:00.000Z" });
    const { core, posts, tick, state } = setup();
    core.applyHttpSnapshot({ threads: [bare] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    await tick(20 * MIN + 1000);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.notEqual(state.threads.a?.outcome, "baseline");
  });

  it("watcher: a completion stamped far in the future arms a sane timer and still stalls", async () => {
    const future = new Date(Date.parse(T_DONE) + 365 * 24 * 60 * MIN).toISOString();
    const { core, posts, timers, clock, tick } = setup();
    core.applyHttpSnapshot({ threads: [shell({ latestRunCompletedAt: future })] });
    await core.evaluate();
    await flush();
    assert.equal(timers.length, 1);
    assert.ok(timers[0].due - clock.now <= 2 ** 31 - 1, "within setTimeout's range");
    await tick(21 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
  });

  it("redaction time is linear: long hostile inputs finish fast", () => {
    const n = 100_000;
    const inputs = {
      "unbroken run": "a".repeat(n),
      "dotted run": `${"a".repeat(20)}.`.repeat(n / 21),
      "secret names": "token ".repeat(n / 6),
      "quoted names": `password": "`.repeat(n / 12),
      "bearer": "Bearer ".repeat(n / 7),
      "hex": "0123456789abcdef".repeat(n / 16),
      "spaces": `key${" ".repeat(n)}x`,
      "url userinfo": `https://${"a".repeat(n)}`,
      "private key": `-----BEGIN PRIVATE KEY-----${"A".repeat(n)}`,
      "authorization": `authorization: ${"x".repeat(n)}`,
    };
    for (const [name, text] of Object.entries(inputs)) {
      for (const fn of [redactStrict, redactSecrets]) {
        const { ms } = timed(() => fn(text));
        assert.ok(ms < 1500, `${name} via ${fn.name}: ${Math.round(ms)} ms`);
      }
    }
  });

  it("quoted secrets are redacted whole: escaped quotes and long values", () => {
    const r = redactStrict(`{"password":"alpha${BS}"bravo charlie","ok":1}`);
    assert.ok(!/alpha|bravo|charlie/.test(r), r);
    assert.ok(r.includes('"ok":1'), r);
    const long = `${"w ".repeat(400)}tail-word`;
    const r2 = redactStrict(`{"api_key": "${long}", "after": "kept"}`);
    assert.ok(!r2.includes("tail-word") && !r2.includes("w w w"), r2.slice(0, 80));
    assert.ok(r2.includes('"after": "kept"'), r2);
    const r3 = redactStrict(`password = 'it${BS}'s long secret' then more`);
    assert.ok(!r3.includes("long secret"), r3);
    assert.ok(r3.includes("then more"), r3);
  });

  it("a branch name is redacted like the message", () => {
    const r = buildWakeResult({ status: "completed", shellThread: shell({ branch: "fix/token=hunter2" }), projection: projection(), runId: RUN });
    assert.ok(!r.branch.includes("hunter2"), r.branch);
    assert.equal(buildWakeResult({ status: "completed", shellThread: shell({ branch: "corebot/stall-payload-review-fixes" }), projection: projection(), runId: RUN }).branch, "corebot/stall-payload-review-fixes");
  });

  it("PR links: thousands of distinct ones cost no more than the cap, order kept", () => {
    const text = Array.from({ length: 20_000 }, (_, i) => `https://github.com/o/r/pull/${i + 1}`).join(" ");
    const { out, ms } = timed(() => pullRequestUrls(shell({ pullRequests: [{ url: "https://github.com/z/z/pull/7?x=1" }] }), text));
    assert.ok(ms < 200, `${Math.round(ms)} ms`);
    assert.equal(out.length, RESULT_PR_MAX);
    assert.deepEqual(out.slice(0, 3), ["https://github.com/z/z/pull/7", "https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"]);
  });

  it("the serialized wake body is bounded even when JSON escaping expands the text", async () => {
    const nul = String.fromCharCode(0).repeat(RESULT_TEXT_MAX);
    const projection2 = { visibleTurnItems: [{ item: { type: "assistant_message", runId: RUN, text: nul, completedAt: T_DONE } }] };
    const r = buildWakeResult({ status: "completed", shellThread: shell(), projection: projection2, runId: RUN });
    assert.ok(JSON.stringify(r.lastMessage.text).length - 2 <= RESULT_TEXT_MAX_BYTES);
    assert.equal(r.lastMessage.truncated, true);
    const { core, posts } = setup({ fetchResultProjection: async () => projection2 });
    core.applyHttpSnapshot({ threads: [shell({ title: "T".repeat(5000), pendingBackgroundTasks: [] })] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    assert.ok(posts[0].title.length <= 300);
    assert.ok(JSON.stringify(posts[0]).length < 20_000, String(JSON.stringify(posts[0]).length));
  });

  it("log lines cut and redact a huge error quickly", () => {
    const { out, ms } = timed(() => formatLogLine("poll-failed", { error: "a".repeat(2_000_000) }, T_DONE));
    assert.ok(ms < 500, `${Math.round(ms)} ms`);
    assert.ok(out.length < 10_000);
  });
});

describe("Codex review round 3: future stamps never fall back to an older one", () => {
  it("a completion a second ahead counts from the first-seen time, not the run's old start", async () => {
    const now = Date.parse(T_DONE);
    const skewed = shell({ latestRunStartedAt: at(-2 * 60 * MIN), latestRunCompletedAt: new Date(now + 1000).toISOString() });
    // From the run's start the stall would already be due (and, before the watcher's first start, recorded as baseline).
    assert.equal(deriveNotifyState(skewed, now, { heldSinceMs: now }), null);
    assert.equal(deriveNotifyState(skewed, now + 21 * MIN, { heldSinceMs: now })?.status, "stalled");
    assert.equal(deriveNotifyState(skewed, now, {})?.status, "stalled", "no first-seen time: fail open");

    const { core, posts, tick, state } = setup({ state: { createdAt: at(-2 * MIN), threads: {} } });
    core.applyHttpSnapshot({ threads: [{ ...skewed, latestRunCompletedAt: new Date(Date.parse(T_DONE) + MIN + 1000).toISOString() }] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    assert.equal(state.threads.a, undefined, "nothing recorded as baseline");
    await tick(22 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
  });

  it("a saved first-seen time in the future is replaced, so a queued thread with an old creation still stalls", async () => {
    const bare = shell({ status: "queued", latestRunCompletedAt: null, latestRunStartedAt: null, latestRunRequestedAt: null, createdAt: "2026-09-01T00:00:00.000Z" });
    const state = { createdAt: at(-2 * MIN), threads: {}, holdSeen: { a: { runId: RUN, at: Date.parse(T_DONE) + 3 * 60 * MIN } } };
    const { core, posts, tick } = setup({ state });
    core.applyHttpSnapshot({ threads: [bare] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    assert.ok(state.holdSeen.a.at <= Date.parse(T_DONE) + MIN, "reset to now");
    await tick(21 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
  });
});

describe("Codex review round 4: no silent wait behind baseline or the idle reminder", () => {
  const bareStamps = { latestRunCompletedAt: null, latestRunStartedAt: null, latestRunRequestedAt: null, createdAt: "2026-09-01T00:00:00.000Z" };

  it("a completed hold with no run time and an old creation stalls instead of deriving idle-unsettled", () => {
    const done = Date.parse(T_DONE);
    const t = shell(bareStamps);
    assert.equal(deriveNotifyState(t, done, { heldSinceMs: done }), null);
    assert.equal(deriveNotifyState(t, done + 20 * MIN, { heldSinceMs: done })?.status, "stalled");
    // With run times the idle reminder is unchanged.
    assert.equal(deriveNotifyState(shell({ createdAt: bareStamps.createdAt }), done + 25 * 60 * MIN, { heldSinceMs: done })?.status, "idle-unsettled");
  });

  it("watcher: that thread's stall is sent, not baselined", async () => {
    const { core, posts, tick, state } = setup({ state: { createdAt: at(-2 * MIN), threads: {} } });
    core.applyHttpSnapshot({ threads: [shell(bareStamps)] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    await tick(21 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.notEqual(state.threads.a?.outcome, "baseline");
  });

  it("watcher: the clock set back before the saved start time does not baseline a new stall", async () => {
    const state = { createdAt: at(3 * 60 * MIN), threads: {}, holdSeen: { a: { runId: RUN, at: Date.parse(T_DONE) + 3 * 60 * MIN } } };
    const bare = shell({ status: "queued", ...bareStamps });
    const { core, posts, tick } = setup({ state });
    core.applyHttpSnapshot({ threads: [bare] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    await tick(21 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.notEqual(state.threads.a?.outcome, "baseline");
  });
});
