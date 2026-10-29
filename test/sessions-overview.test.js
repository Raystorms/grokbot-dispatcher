// lib/sessions/overview.js: every bot-run thread or session across backends (the `sessions` command and the
// setup page's Sessions section), built only through the backend interface (lib/backend/index.js), never a
// specific backend's own code.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CAPABILITIES, registerBackend } from "../lib/backend/index.js";
import { lastRunStatus, listSessionOverview, sessionOverviewStatus } from "../lib/sessions/overview.js";
import { run as runSessions } from "../lib/cli/commands/sessions.js";
import { updateTakeover } from "../lib/state/takeover-store.js";
import { withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";
import { setBotName } from "../lib/state/bots.js";
import { upsertThread } from "../lib/state/thread-store.js";

/**
 * A backend whose `events.snapshot` and `threads.list` return what's given; `fail` throws from `connect`,
 * `events` or `threads` instead. Every other method of a declared group is a harmless stub (never called here),
 * satisfying the backend contract's "a group is all or nothing" rule.
 */
function fakeBackend(name, { snapshot = { threads: [], archivedThreads: [] }, threads = [], fail = null } = {}) {
  const stub = (group) => Object.fromEntries(CAPABILITIES[group].map((m) => [m, async () => { throw new Error(`${group}.${m} not stubbed`); }]));
  return {
    name,
    connect: async () => {
      if (fail === "connect") throw new Error(`${name}: connect failed`);
      return {};
    },
    events: {
      ...stub("events"),
      snapshot: async () => {
        if (fail === "events") throw new Error(`${name}: events failed`);
        return snapshot;
      },
    },
    threads: {
      ...stub("threads"),
      list: async () => {
        if (fail === "threads") throw new Error(`${name}: threads failed`);
        return threads;
      },
    },
  };
}

/** A temp home with notify.json's bots and each bot's threads in the thread store, under the test's isolated HOME. */
function seedHome({ bots = {}, logs = {} } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-sessions-overview-"));
  const dir = path.join(home, ".grokbot-dispatcher");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "notify.json"), JSON.stringify({ bots }));
  for (const [bot, records] of Object.entries(logs)) for (const rec of records) upsertThread({ ...rec, bot }, { dir });
  return home;
}

const BOT_ENTRY = { url: "https://hooks.example.com/x", key: "Bearer sekret" };

describe("sessionOverviewStatus", () => {
  it("taken-over wins over anything live", () => {
    assert.equal(sessionOverviewStatus({ status: "running", activeRunId: "r1" }, { state: "taken-over" }), "taken-over");
    assert.equal(sessionOverviewStatus({ status: "running", activeRunId: "r1" }, { state: "paused" }), "taken-over");
    assert.equal(sessionOverviewStatus(null, { state: "taken-over" }), "taken-over");
  });
  it("no live match: unknown", () => {
    assert.equal(sessionOverviewStatus(null, null), "unknown");
  });
  it("a pending approval or question: waiting", () => {
    assert.equal(sessionOverviewStatus({ status: "idle", pendingRuntimeRequest: { id: "a1" } }, null), "waiting");
  });
  it("a run going (or about to): running", () => {
    assert.equal(sessionOverviewStatus({ status: "running", activeRunId: "r1" }, null), "running");
    assert.equal(sessionOverviewStatus({ status: "starting", activeRunId: "r1" }, null), "running");
  });
  it("anything else: idle", () => {
    assert.equal(sessionOverviewStatus({ status: "idle" }, null), "idle");
    assert.equal(sessionOverviewStatus({ status: "completed" }, null), "idle");
    assert.equal(sessionOverviewStatus({ status: "interrupted" }, null), "idle");
    assert.equal(sessionOverviewStatus({ status: "idle" }, { state: "handed-back" }), "idle", "handed-back is not a held state");
  });
});

describe("lastRunStatus", () => {
  it("how an idle thread's last run ended: its end status, or limit for a usage-limit stop", () => {
    assert.equal(lastRunStatus({ status: "completed", latestRunId: "r1" }), "completed");
    assert.equal(lastRunStatus({ status: "failed", latestRunId: "r1" }), "failed");
    assert.equal(lastRunStatus({ status: "failed", lastErrorClass: "usage_limit", latestRunId: "r1" }), "limit");
    assert.equal(lastRunStatus({ status: "interrupted" }), "interrupted");
  });
  it("no ended run, or no live thread: null", () => {
    assert.equal(lastRunStatus({ status: "idle" }), null);
    assert.equal(lastRunStatus({ status: "running" }), null);
    assert.equal(lastRunStatus(null), null);
  });
});

describe("listSessionOverview", () => {
  it("merges a bot's logged thread with its backend's live state and the exact open command, under its display name", async () => {
    const home = seedHome({
      bots: { [BOT_ID]: BOT_ENTRY },
      logs: { [BOT_ID]: [{ threadId: "fake-1", backend: "fakecli", title: "Fix tests", worktreePath: "/old/path", branch: "main" }] },
    });
    const remove = registerBackend(
      fakeBackend("fakecli", {
        snapshot: {
          threads: [{ id: "fake-1", title: "Fix tests (live)", status: "running", activeRunId: "fake-1:turn:1", updatedAt: "2026-10-02T00:00:00.000Z", worktreePath: "/wt/fix", branch: "fix/tests" }],
          archivedThreads: [],
        },
        threads: [{ id: "fake-1", open: "fakecli attach fake-1" }],
      }),
    );
    try {
      await withHome(home, async () => {
        setBotName(BOT_ID, "CoreBot");
        const { rows, warnings } = await listSessionOverview({});
        assert.deepEqual(warnings, []);
        assert.deepEqual(rows, [
          {
            bot: BOT_ID,
            botName: "CoreBot",
            backend: "fakecli",
            threadId: "fake-1",
            title: "Fix tests (live)",
            status: "running",
            lastActivityAt: "2026-10-02T00:00:00.000Z",
            open: "fakecli attach fake-1",
            worktreePath: "/wt/fix",
            branch: "fix/tests",
          },
        ]);
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("adds the link that opens a session in the backend's app, only an app's own link (never a web or script one)", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY },
      logs: { CoreBot: ["fake-1", "fake-2", "fake-3"].map((threadId) => ({ threadId, backend: "fakecli", title: threadId })) },
    });
    const remove = registerBackend(
      fakeBackend("fakecli", {
        threads: [
          { id: "fake-1", open: "fakecli attach fake-1", appLink: "fakeapp://threads/fake-1" },
          { id: "fake-2", appLink: "https://example.com/threads/fake-2" },
          { id: "fake-3", appLink: "javascript://alert(1)" },
        ],
      }),
    );
    try {
      await withHome(home, async () => {
        const { rows } = await listSessionOverview({});
        const byId = Object.fromEntries(rows.map((r) => [r.threadId, r]));
        assert.equal(byId["fake-1"].appLink, "fakeapp://threads/fake-1");
        assert.equal(byId["fake-1"].open, "fakecli attach fake-1");
        assert.equal("appLink" in byId["fake-2"], false);
        assert.equal("appLink" in byId["fake-3"], false);
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("an idle thread's row says how its last run ended (runStatus); a running one has none", async () => {
    const home = seedHome({
      bots: { [BOT_ID]: BOT_ENTRY },
      logs: { [BOT_ID]: [{ threadId: "fake-done", backend: "fakecli" }, { threadId: "fake-limit", backend: "fakecli" }, { threadId: "fake-run", backend: "fakecli" }] },
    });
    const remove = registerBackend(
      fakeBackend("fakecli", {
        snapshot: {
          threads: [
            { id: "fake-done", status: "completed", latestRunId: "r1" },
            { id: "fake-limit", status: "failed", lastErrorClass: "usage_limit", latestRunId: "r2" },
            { id: "fake-run", status: "running", activeRunId: "r3" },
          ],
          archivedThreads: [],
        },
      }),
    );
    try {
      await withHome(home, async () => {
        const { rows } = await listSessionOverview({});
        const byId = Object.fromEntries(rows.map((r) => [r.threadId, [r.status, r.runStatus]]));
        assert.deepEqual(byId, { "fake-done": ["idle", "completed"], "fake-limit": ["idle", "limit"], "fake-run": ["running", undefined] });
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("falls back to the logged title, worktree and branch when the backend has no live match", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY },
      logs: { CoreBot: [{ threadId: "fake-gone", backend: "fakecli", title: "Logged title", worktreePath: "/wt/gone", branch: "gone" }] },
    });
    const remove = registerBackend(fakeBackend("fakecli"));
    try {
      await withHome(home, async () => {
        const { rows, warnings } = await listSessionOverview({});
        assert.deepEqual(warnings, []);
        assert.deepEqual(rows[0], {
          bot: "CoreBot",
          // No display name kept for it.
          botName: null,
          backend: "fakecli",
          threadId: "fake-gone",
          title: "Logged title",
          status: "unknown",
          lastActivityAt: null,
          open: null,
          worktreePath: "/wt/gone",
          branch: "gone",
        });
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--bot keeps only that bot's logged threads; without it, every configured bot's", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY, GuideBot: BOT_ENTRY },
      logs: {
        CoreBot: [{ threadId: "fake-1", backend: "fakecli", title: "Core thread" }],
        GuideBot: [{ threadId: "fake-2", backend: "fakecli", title: "Guide thread" }],
      },
    });
    const remove = registerBackend(fakeBackend("fakecli"));
    try {
      await withHome(home, async () => {
        const all = await listSessionOverview({});
        assert.deepEqual(all.rows.map((r) => r.bot).sort(), ["CoreBot", "GuideBot"]);
        const justCore = await listSessionOverview({ bot: "CoreBot" });
        assert.deepEqual(justCore.rows.map((r) => r.threadId), ["fake-1"]);
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--backend keeps only that backend's threads", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY },
      logs: {
        CoreBot: [
          { threadId: "fake-1", backend: "fakecli", title: "On fakecli" },
          { threadId: "t3:project:x:y", backend: "t3", title: "On t3" },
        ],
      },
    });
    const remove = registerBackend(fakeBackend("fakecli"));
    try {
      await withHome(home, async () => {
        const { rows, warnings } = await listSessionOverview({ backend: "fakecli" });
        assert.deepEqual(rows.map((r) => r.threadId), ["fake-1"]);
        // t3 is a real, registered backend (no fake key, no running server): it is simply never asked.
        assert.deepEqual(warnings, []);
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a backend this install doesn't have: a warning, its threads show unknown", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY },
      logs: { CoreBot: [{ threadId: "ghost-1", backend: "ghost", title: "Orphaned" }] },
    });
    await withHome(home, async () => {
      const { rows, warnings } = await listSessionOverview({});
      assert.equal(rows[0].status, "unknown");
      assert.ok(warnings.some((w) => w.includes('"ghost"') && w.includes("not one this grokbot-dispatcher has")));
    });
    rmSync(home, { recursive: true, force: true });
  });

  it("a backend that can't be read: a warning, no crash, the thread's status unknown", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY },
      logs: { CoreBot: [{ threadId: "fake-1", backend: "fakecli", title: "Fix tests" }] },
    });
    const remove = registerBackend(fakeBackend("fakecli", { fail: "connect" }));
    try {
      await withHome(home, async () => {
        const { rows, warnings } = await listSessionOverview({});
        assert.equal(rows[0].status, "unknown");
        assert.equal(rows[0].open, null);
        assert.ok(warnings[0].includes("fakecli"));
        assert.ok(warnings[0].includes("connect failed"));
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("live status failing doesn't cost the open command, and the other way round: the two reads are independent", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY },
      logs: { CoreBot: [{ threadId: "fake-1", backend: "fakecli", title: "Fix tests" }] },
    });
    const eventsDown = registerBackend(fakeBackend("fakecli", { fail: "events", threads: [{ id: "fake-1", open: "fakecli attach fake-1" }] }));
    try {
      await withHome(home, async () => {
        const { rows, warnings } = await listSessionOverview({});
        assert.equal(rows[0].status, "unknown");
        assert.equal(rows[0].open, "fakecli attach fake-1", "threads.list still ran, so the open command is still there");
        assert.ok(warnings[0].includes("thread status could not be read"));
      });
    } finally {
      eventsDown();
    }

    const threadsDown = registerBackend(fakeBackend("fakecli", { fail: "threads", snapshot: { threads: [{ id: "fake-1", status: "running", activeRunId: "fake-1:turn:1" }], archivedThreads: [] } }));
    try {
      await withHome(home, async () => {
        const { rows, warnings } = await listSessionOverview({});
        assert.equal(rows[0].status, "running", "events.snapshot still ran, so status is still there");
        assert.equal(rows[0].open, null);
        assert.ok(warnings[0].includes("open commands could not be read"));
      });
    } finally {
      threadsDown();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("the user has the thread: status is taken-over even while it's live and running", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY },
      logs: { CoreBot: [{ threadId: "fake-1", backend: "fakecli", title: "Fix tests" }] },
    });
    const remove = registerBackend(
      fakeBackend("fakecli", { snapshot: { threads: [{ id: "fake-1", title: "Fix tests", status: "running", activeRunId: "fake-1:turn:1" }], archivedThreads: [] } }),
    );
    try {
      await withHome(home, async () => {
        updateTakeover("fake-1", () => ({ bot: "CoreBot", state: "taken-over", since: "now", at: "now" }));
        const { rows } = await listSessionOverview({});
        assert.equal(rows[0].status, "taken-over");
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("masks anything secret-shaped in the open command, worktree path or branch (titles are never redacted, see docs/standards.md)", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY },
      logs: { CoreBot: [{ threadId: "fake-1", backend: "fakecli", title: "token=example-secret in the title stays as is" }] },
    });
    const remove = registerBackend(
      fakeBackend("fakecli", {
        snapshot: { threads: [{ id: "fake-1", status: "idle", worktreePath: "/tmp/token=example-secret/project", branch: "feature/key=example-secret" }], archivedThreads: [] },
        threads: [{ id: "fake-1", open: "fakecli attach --token=example-secret" }],
      }),
    );
    try {
      await withHome(home, async () => {
        const { rows } = await listSessionOverview({});
        const row = rows[0];
        assert.equal(row.title, "token=example-secret in the title stays as is");
        assert.ok(!row.open.includes("example-secret"), row.open);
        assert.ok(!row.worktreePath.includes("example-secret"), row.worktreePath);
        assert.ok(!row.branch.includes("example-secret"), row.branch);
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("sorts newest last activity first", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY },
      logs: {
        CoreBot: [
          { threadId: "fake-old", backend: "fakecli", title: "Older" },
          { threadId: "fake-new", backend: "fakecli", title: "Newer" },
        ],
      },
    });
    const remove = registerBackend(
      fakeBackend("fakecli", {
        snapshot: {
          threads: [
            { id: "fake-old", status: "idle", updatedAt: "2026-10-01T00:00:00.000Z" },
            { id: "fake-new", status: "idle", updatedAt: "2026-10-05T00:00:00.000Z" },
          ],
          archivedThreads: [],
        },
      }),
    );
    try {
      await withHome(home, async () => {
        const { rows } = await listSessionOverview({});
        assert.deepEqual(rows.map((r) => r.threadId), ["fake-new", "fake-old"]);
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("sessions command", () => {
  it("prints ok, sessions and, if any, warnings; never the config bots it didn't filter to", async () => {
    const home = seedHome({
      bots: { CoreBot: BOT_ENTRY },
      logs: { CoreBot: [{ threadId: "fake-1", backend: "fakecli", title: "Fix tests" }, { threadId: "ghost-1", backend: "ghost", title: "Orphaned" }] },
    });
    const remove = registerBackend(fakeBackend("fakecli", { snapshot: { threads: [{ id: "fake-1", status: "idle" }], archivedThreads: [] } }));
    try {
      await withHome(home, async () => {
        const out = await runSessions({ values: {} });
        assert.equal(out.ok, true);
        assert.equal(out.sessions.length, 2);
        assert.ok(out.warnings[0].includes("ghost"));

        const filtered = await runSessions({ values: { bot: "CoreBot", backend: "fakecli" } });
        assert.deepEqual(filtered.sessions.map((s) => s.threadId), ["fake-1"]);
        assert.equal(filtered.warnings, undefined);
      });
    } finally {
      remove();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
