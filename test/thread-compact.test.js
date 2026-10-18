import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  assertThreadReadyForCompaction,
  buildCompactDispatchCommand,
  cacheAdvertisesCompactCommand,
  compactionOutcomeFromItem,
  nativeCompactionMethod,
  newestCompactionItem,
  resolveCompactionSupport,
  resolveThreadProvider,
} from "../lib/thread-compact.js";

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

  it("detects compact slash command in provider cache", () => {
    assert.equal(cacheAdvertisesCompactCommand({ slashCommands: [{ name: "compact" }] }), true);
    assert.equal(cacheAdvertisesCompactCommand({ slashCommandsPending: true, slashCommands: [] }), false);
    assert.equal(cacheAdvertisesCompactCommand({ slashCommands: [{ name: "logout" }] }), false);
  });

  it("allows claudeAgent and codex via server adapters when cache lacks slash list", () => {
    const dir = mkdtempSync(join(tmpdir(), "t3bot-cache-"));
    const support = resolveCompactionSupport(
      { driver: "codex", instanceId: "codex" },
      {
        providerCachePath: (id) => join(dir, `${id}.json`),
        existsSync: () => false,
      },
    );
    assert.equal(support.supported, true);
    assert.match(support.method, /thread\/compact\/start/);
    assert.match(nativeCompactionMethod("claudeAgent"), /ClaudeAdapterV2/);
  });

  it("rejects providers without compact support", () => {
    const dir = mkdtempSync(join(tmpdir(), "t3bot-cache-"));
    writeFileSync(
      join(dir, "grok.json"),
      JSON.stringify({ slashCommands: [{ name: "help" }], driver: "grok" }),
    );
    const support = resolveCompactionSupport(
      { driver: "grok", instanceId: "grok" },
      { providerCachePath: (id) => join(dir, `${id}.json`) },
    );
    assert.equal(support.supported, false);
    assert.match(support.reason, /no known T3 compaction adapter/);
  });

  it("reads compaction outcome from turn items", () => {
    const done = compactionOutcomeFromItem({
      id: "ti-1",
      type: "compaction",
      status: "completed",
      beforeTokenCount: 100,
      afterTokenCount: 40,
    });
    assert.equal(done.compacted, true);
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
});
