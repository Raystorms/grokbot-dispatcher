import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertThreadReadyForCompaction,
  buildCompactDispatchCommand,
  compactThreadContext,
  compactionOutcomeFromItem,
  isProviderCompactionUnsupportedError,
  newestCompactionItem,
  resolveThreadProvider,
} from "../lib/backend/t3/thread-compact.js";

describe("thread compact helpers", () => {
  const idleProjection = {
    runs: [{ id: "run-1", status: "completed", providerThreadId: "pt-1" }],
    runtimeRequests: [],
    providerThreads: [
      {
        id: "pt-1",
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        lastRunOrdinal: 1,
      },
    ],
    turnItems: [],
  };

  it("refuses when a turn is active or queued", () => {
    for (const status of ["running", "queued", "waiting", "preparing"]) {
      assert.throws(
        () =>
          assertThreadReadyForCompaction({
            runs: [{ id: "run-x", status }],
            runtimeRequests: [],
          }),
        /Cannot compact/,
      );
    }
    assertThreadReadyForCompaction(idleProjection);
  });

  it("refuses when approval is pending", () => {
    assert.throws(
      () =>
        assertThreadReadyForCompaction({
          runs: [],
          runtimeRequests: [{ id: "req-1", kind: "permission", status: "pending" }],
        }),
      /approval/,
    );
  });

  it("builds maintenance message.dispatch for /compact", () => {
    const cmd = buildCompactDispatchCommand({ threadId: "th_1" });
    assert.equal(cmd.type, "message.dispatch");
    assert.equal(cmd.text, "/compact");
    assert.deepEqual(cmd.attachments, []);
    assert.equal(cmd.dispatchMode.type, "start_immediately");
    assert.equal(cmd.creationSource, "mcp");
  });

  it("resolves provider from active provider thread", () => {
    const provider = resolveThreadProvider({
      thread: { activeProviderThreadId: "pt-1" },
      providerThreads: [
        { id: "pt-0", driver: "codex", providerInstanceId: "codex", lastRunOrdinal: 1 },
        { id: "pt-1", driver: "claudeAgent", providerInstanceId: "claudeAgent", lastRunOrdinal: 2 },
      ],
    });
    assert.deepEqual(provider, { instanceId: "claudeAgent", driver: "claudeAgent" });
  });

  it("reads compaction outcome and token counts from turn items", () => {
    const done = compactionOutcomeFromItem({
      id: "ti-1",
      type: "compaction",
      status: "completed",
      beforeTokenCount: 100,
      afterTokenCount: 40,
    });
    assert.equal(done.compacted, true);
    assert.equal(done.beforeTokenCount, 100);
    assert.equal(done.afterTokenCount, 40);
    assert.match(done.detail, /100→40/);

    const newest = newestCompactionItem(
      {
        turnItems: [
          { id: "old", type: "compaction", status: "completed" },
          { id: "new", type: "compaction", status: "running" },
        ],
      },
      new Set(["old"]),
    );
    assert.equal(newest.id, "new");
  });

  it("detects server unsupported compaction errors", () => {
    assert.equal(
      isProviderCompactionUnsupportedError(
        new Error('{"message":"This provider does not support context compaction."}'),
      ),
      true,
    );
  });

  it("dispatches /compact and maps unsupported provider failure", async () => {
    const result = await compactThreadContext("token", "th_1", {
      getThreadProjectionOverWs: async () => idleProjection,
      dispatchOrchestrationCommand: async () => {
        throw new Error(PROVIDER_UNSUPPORTED());
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.method, "message.dispatch");
    assert.equal(result.provider, "claudeAgent");
    assert.equal(result.detail, "This provider does not support context compaction.");
  });

  it("waits for compaction item and returns token counts", async () => {
    let polls = 0;
    const result = await compactThreadContext("token", "th_1", {
      wait: true,
      timeoutRaw: "30",
      getThreadProjectionOverWs: async () => idleProjection,
      dispatchOrchestrationCommand: async () => ({ sequence: 1 }),
      getThreadSnapshot: async () => {
        polls += 1;
        if (polls < 2) {
          return { projection: { ...idleProjection, turnItems: [] } };
        }
        return {
          projection: {
            ...idleProjection,
            turnItems: [
              {
                id: "ti-new",
                type: "compaction",
                status: "completed",
                beforeTokenCount: 900,
                afterTokenCount: 200,
              },
            ],
          },
        };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.compacted, true);
    assert.equal(result.beforeTokenCount, 900);
    assert.equal(result.afterTokenCount, 200);
  });

  it("reports the dispatched message even when the wait fails", async () => {
    const dispatched = [];
    await assert.rejects(
      compactThreadContext("token", "th_1", {
        wait: true,
        timeoutRaw: "30",
        getThreadProjectionOverWs: async () => idleProjection,
        dispatchOrchestrationCommand: async () => ({ sequence: 1 }),
        getThreadSnapshot: async () => {
          throw new Error("socket closed");
        },
        beforeDispatch: (id) => dispatched.push(id),
      }),
      /socket closed/,
    );
    assert.equal(dispatched.length, 1);
    assert.ok(dispatched[0]);
  });
});

function PROVIDER_UNSUPPORTED() {
  return "This provider does not support context compaction.";
}
