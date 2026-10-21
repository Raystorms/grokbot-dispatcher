import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  deriveNotifyState,
  planNotifications,
  readNotifyState,
  readTrackedThreads,
  writeNotifyState,
} from "../lib/notify-state.js";
import { postNotify } from "../lib/notify-send.js";
import { watcherLiveness, STALE_AFTER_MS } from "../lib/watcher.js";
import { pickTestThread } from "../lib/commands/notify-cmd.js";

function shellThread(overrides = {}) {
  return {
    id: "th_1",
    projectId: "proj_1",
    title: "Fix bug",
    status: "running",
    latestRunId: "run_1",
    latestRunCompletedAt: null,
    pendingRuntimeRequest: null,
    latestVisibleMessage: { text: "secret thread content" },
    ...overrides,
  };
}

const tracked = [{ bot: "CoreBot", threadId: "th_1" }];
const yes = () => true;

describe("deriveNotifyState", () => {
  it("is null while running or idle", () => {
    assert.equal(deriveNotifyState(shellThread()), null);
    assert.equal(deriveNotifyState(shellThread({ status: "waiting" })), null);
    assert.equal(deriveNotifyState(shellThread({ status: "idle", latestRunId: null })), null);
  });

  it("keys terminal states by run id", () => {
    const d = deriveNotifyState(
      shellThread({ status: "completed", latestRunCompletedAt: "2026-10-21T07:00:00.000Z" }),
    );
    assert.deepEqual(d, { status: "completed", key: "completed:run_1", at: "2026-10-21T07:00:00.000Z" });
    assert.equal(deriveNotifyState(shellThread({ status: "failed" })).key, "failed:run_1");
  });

  it("prefers a pending approval over run status", () => {
    const d = deriveNotifyState(
      shellThread({
        status: "waiting",
        pendingRuntimeRequest: { id: "req_9", kind: "permission", createdAt: "2026-10-21T07:01:00.000Z" },
      }),
    );
    assert.equal(d.status, "approval-pending");
    assert.equal(d.key, "approval:req_9");
  });
});

describe("planNotifications", () => {
  it("sends once per state change and never includes thread content", () => {
    const state = { threads: {} };
    const live = new Map([["th_1", shellThread({ status: "completed" })]]);
    const first = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes, nowIso: "N" });
    assert.equal(first.send.length, 1);
    assert.deepEqual(first.send[0].payload, {
      bot: "CoreBot",
      threadId: "th_1",
      title: "Fix bug",
      projectId: "proj_1",
      status: "completed",
      at: "N",
    });
    assert.ok(!JSON.stringify(first.send[0].payload).includes("secret"));

    state.threads.th_1 = { key: first.send[0].key };
    const again = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(again.send.length, 0);

    live.set("th_1", shellThread({ status: "completed", latestRunId: "run_2" }));
    const next = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(next.send.length, 1);
    assert.equal(next.send[0].key, "completed:run_2");
  });

  it("notifies approval then completion of the same run", () => {
    const state = { threads: {} };
    const live = new Map([
      ["th_1", shellThread({ status: "waiting", pendingRuntimeRequest: { id: "req_1", kind: "permission" } })],
    ]);
    const a = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(a.send[0].payload.status, "approval-pending");
    state.threads.th_1 = { key: a.send[0].key };
    live.set("th_1", shellThread({ status: "completed" }));
    const b = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(b.send[0].payload.status, "completed");
  });

  it("baseline records current states without sending (first run catch-up guard)", () => {
    const live = new Map([["th_1", shellThread({ status: "completed" })]]);
    const r = planNotifications({ tracked, liveById: live, state: { threads: {} }, baseline: true, isConfigured: yes });
    assert.equal(r.send.length, 0);
    assert.equal(r.record.th_1.outcome, "baseline");
    assert.equal(r.record.th_1.key, "completed:run_1");
  });

  it("catches up a completion missed while the watcher was down", () => {
    const state = { threads: { th_1: { key: "approval:req_1" } } };
    const live = new Map([["th_1", shellThread({ status: "failed", latestRunId: "run_1" })]]);
    const r = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(r.send.length, 1);
    assert.equal(r.send[0].payload.status, "failed");
  });

  it("never sends states older than the watcher's first start (notBefore)", () => {
    const live = new Map([
      ["th_1", shellThread({ status: "completed", latestRunCompletedAt: "2026-10-21T06:00:00.000Z" })],
    ]);
    const args = { tracked, liveById: live, state: { threads: {} }, baseline: false, isConfigured: yes };
    const old = planNotifications({ ...args, notBefore: "2026-10-21T07:00:00.000Z" });
    assert.equal(old.send.length, 0);
    assert.equal(old.record.th_1.outcome, "baseline");
    const fresh = planNotifications({ ...args, notBefore: "2026-10-21T05:00:00.000Z" });
    assert.equal(fresh.send.length, 1);
  });

  it("skips deleted threads", () => {
    const live = new Map([["th_1", shellThread({ status: "completed", deletedAt: "2026-10-21T07:00:00.000Z" })]]);
    const r = planNotifications({ tracked, liveById: live, state: { threads: {} }, baseline: false, isConfigured: yes });
    assert.equal(r.send.length, 0);
    assert.deepEqual(r.record, {});
  });

  it("records unconfigured bots silently and ignores untracked or missing threads", () => {
    const live = new Map([
      ["th_1", shellThread({ status: "completed" })],
      ["th_other", shellThread({ id: "th_other", status: "completed" })],
    ]);
    const r = planNotifications({
      tracked: [...tracked, { bot: "ScribeBot", threadId: "th_gone" }],
      liveById: live,
      state: { threads: {} },
      baseline: false,
      isConfigured: () => false,
    });
    assert.equal(r.send.length, 0);
    assert.equal(r.record.th_1.outcome, "no-config");
    assert.equal(r.record.th_other, undefined);
    assert.equal(r.record.th_gone, undefined);
  });
});

describe("notify state files", () => {
  it("reads tracked threads from every bot log, first log wins", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3bot-notify-"));
    writeFileSync(path.join(dir, "CoreBot.threads.json"), JSON.stringify({ threads: [{ threadId: "a" }, { threadId: "b" }] }));
    writeFileSync(path.join(dir, "scribebot.threads.json"), JSON.stringify({ threads: [{ threadId: "b" }, { threadId: "c" }] }));
    writeFileSync(path.join(dir, "broken.threads.json"), "{nope");
    writeFileSync(path.join(dir, "CoreBot.token"), "x");
    assert.deepEqual(readTrackedThreads({ botsDir: dir }), [
      { bot: "CoreBot", threadId: "a" },
      { bot: "CoreBot", threadId: "b" },
      { bot: "scribebot", threadId: "c" },
    ]);
  });

  it("round-trips state and reports whether it existed", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3bot-notify-"));
    const stateFile = path.join(dir, "notify-state.json");
    assert.equal(readNotifyState({ stateFile }).exists, false);
    writeNotifyState({ version: 1, threads: { a: { key: "completed:r" } } }, { stateFile });
    const read = readNotifyState({ stateFile });
    assert.equal(read.exists, true);
    assert.equal(read.state.threads.a.key, "completed:r");
    writeFileSync(stateFile, "garbage");
    const corrupt = readNotifyState({ stateFile });
    assert.equal(corrupt.exists, true);
    assert.deepEqual(corrupt.state.threads, {});
    // Cutoff = last write, so a corrupt file cannot replay every old completion.
    assert.ok(Number.isFinite(Date.parse(corrupt.state.createdAt)));
  });
});

describe("postNotify", () => {
  const entry = { url: "https://example.test/hook", key: "Bearer k", header: "Authorization" };
  const noSleep = { sleep: async () => {}, retryDelaysMs: [1, 1] };

  it("sends the key verbatim in the configured header", async () => {
    let seen;
    const res = await postNotify(entry, { a: 1 }, {
      ...noSleep,
      fetch: async (url, init) => {
        seen = { url, init };
        return { ok: true, status: 200 };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(seen.init.headers.Authorization, "Bearer k");
    assert.equal(seen.init.body, '{"a":1}');
  });

  it("retries network errors and 5xx, then gives up", async () => {
    let calls = 0;
    const res = await postNotify(entry, {}, {
      ...noSleep,
      fetch: async () => {
        calls++;
        if (calls === 1) throw new Error("ECONNRESET");
        return { ok: false, status: 503 };
      },
    });
    assert.equal(calls, 3);
    assert.equal(res.ok, false);
    assert.equal(res.permanent, undefined);
  });

  it("does not retry a 401", async () => {
    let calls = 0;
    const res = await postNotify(entry, {}, { ...noSleep, fetch: async () => (calls++, { ok: false, status: 401 }) });
    assert.equal(calls, 1);
    assert.equal(res.permanent, true);
  });
});

describe("watcher liveness and test-thread pick", () => {
  it("needs a live pid and a fresh heartbeat", () => {
    const now = Date.parse("2026-10-21T07:00:00Z");
    const alive = { kill: () => true };
    const dead = { kill: () => { throw Object.assign(new Error("x"), { code: "ESRCH" }); } };
    const fresh = { pid: 42, heartbeatAt: new Date(now - 5000).toISOString() };
    assert.equal(watcherLiveness(fresh, now, alive).running, true);
    assert.equal(watcherLiveness(fresh, now, dead).reason, "process-gone");
    const stale = { pid: 42, heartbeatAt: new Date(now - STALE_AFTER_MS - 1).toISOString() };
    assert.equal(watcherLiveness(stale, now, alive).reason, "heartbeat-stale");
    assert.equal(watcherLiveness(null, now, alive).reason, "no-pid-file");
  });

  it("picks the newest logged thread unless one is given", () => {
    const log = [
      { threadId: "old", createdAt: "2026-10-20T00:00:00Z" },
      { threadId: "new", createdAt: "2026-10-21T00:00:00Z" },
    ];
    assert.equal(pickTestThread(log), "new");
    assert.equal(pickTestThread(log, "given"), "given");
    assert.equal(pickTestThread([]), null);
  });
});
