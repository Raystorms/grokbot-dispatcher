// `merge-when-green`: the command pins the head and queues; the watcher waits for the required checks, merges that
// exact head, settles, syncs and wakes the bot once. Fake gh only: nothing real is merged.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OTHER_THREAD_ID, THREAD_ID } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { guardChildProcesses } from "./helpers/child-guard.js";
import { gitIn, makeRepos } from "./repo-helpers.js";
import { check, fakeCi, HEAD, MERGE_COMMIT, NEW_HEAD, pr, REPO, UPDATED_HEAD } from "./gh-ci-helpers.js";
import { run as mergeWhenGreen } from "../lib/cli/commands/merge-when-green.js";
import { BLOCKED_GRACE_MS } from "../lib/repo/merge-advance.js";
import { MAX_WAKE_TRIES, readPendingMerges } from "../lib/repo/merge-store.js";
import { createMergeWatch } from "../lib/watcher/merge-watch.js";
import { getThread, setKeepOpen, upsertThread } from "../lib/state/thread-store.js";
import { wakeHints } from "../lib/wake/hints.js";

guardChildProcesses();

const BOT = "CoreBot";
const MIN = 60_000;
const refusal = async (fn) => {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  assert.fail("expected a refusal");
};

/** A test world: a home with the thread store, the fake CI, a clock, and a watcher whose wakes are collected. */
function world({ ci = {}, home, lanes, bot = { url: "https://example.com/hook" } } = {}) {
  const dir = home ?? realpathSync(mkdtempSync(path.join(tmpdir(), "gd-mwg-")));
  const gh = fakeCi(ci);
  let now = Date.parse("2026-11-03T09:00:00Z");
  const wakes = [];
  const settled = [];
  const synced = [];
  const restarts = [];
  const deliver = { result: () => ({ ok: true, attempts: 1 }) };
  const deps = {
    run: gh.run,
    env: {},
    cwd: dir,
    now: () => now,
    readSettings: () => ({}),
    // A settle on the bot's behalf leaves a thread it keeps open as it is (lib/sessions/thread-actions.js organizeThread `auto`).
    organizeThread: async ({ thread, auto }) => {
      if (auto && getThread(thread)?.keepOpen) return { threadId: thread, action: "settle", settled: false, keptOpen: true };
      settled.push(thread);
      return { threadId: thread, action: "settle" };
    },
    sync: async ({ repoPath }) => {
      synced.push(repoPath);
      return { checkout: repoPath, action: "fast-forwarded" };
    },
  };
  const logs = [];
  const watcher = () =>
    createMergeWatch(
      {
        log: (event, fields) => logs.push({ event, ...fields }),
        ...(lanes ? { lanes } : {}),
        canSend: () => true,
        readConfig: () => ({ bots: { [BOT]: bot } }),
        deliver: async (_entry, wake) => {
          const r = deliver.result();
          if (r.ok) wakes.push(wake.payload);
          return r;
        },
        restart: async () => restarts.push(now),
      },
      deps,
    );
  return {
    home: dir,
    gh,
    deps,
    wakes,
    settled,
    synced,
    restarts,
    deliver,
    logs,
    watcher,
    tick: (ms) => (now += ms),
    queue: (values = {}, flags = {}, lists = {}) => mergeWhenGreen({ values: { bot: BOT, pr: "7", repo: REPO, ...values }, flags, lists }, "merge-when-green", deps),
    in: (fn) => withHome(dir, fn),
  };
}

describe("merge-when-green", () => {
  it("pins the head and returns at once; the watcher waits for the required checks, merges that head, settles, syncs and wakes once", async () => {
    const w = world({ ci: { checks: [check("build", "pending"), check("lint", "fail", { job: 201 })], required: ["build"] } });
    const settle = w.deps.organizeThread;
    w.deps.organizeThread = async (args) => ({
      ...await settle(args),
      deletedScheduledTasks: ["task_deleted"],
      warnings: ["Could not delete task_held."],
    });
    await w.in(async () => {
      // Linked to the PR; another thread on a branch of the same name, in no known checkout, isn't the PR's.
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "claude", branch: "feature", prUrls: [pr().url] });
      upsertThread({ bot: BOT, threadId: OTHER_THREAD_ID, backend: "t3", branch: "feature" });
      const out = await w.queue({}, {}, { sync: [w.home] });
      assert.equal(out.ok, true);
      assert.equal(out.queued, true);
      assert.equal(out.pending.headSha, HEAD);
      assert.deepEqual(out.pending.threads, [THREAD_ID], "the thread that owns the branch, by its full id");
      assert.equal(w.gh.count("pr", "merge"), 0, "nothing merged by the command");

      const watcher = w.watcher();
      await watcher.pass();
      assert.equal(w.gh.count("pr", "merge"), 0, "a required check still runs");
      assert.equal(w.wakes.length, 0);

      // The required check passes; `lint` (not required) still fails.
      w.gh.state.checks = [check("build", "pass"), check("lint", "fail", { job: 201 })];
      w.tick(MIN);
      await watcher.pass();
      const merge = w.gh.calls.find((c) => c[0] === "pr" && c[1] === "merge");
      assert.deepEqual(merge, ["pr", "merge", "7", "-R", REPO, "--merge", "--match-head-commit", HEAD]);
      assert.deepEqual(w.settled, [THREAD_ID]);
      assert.deepEqual(w.synced, [w.home]);
      assert.equal(w.wakes.length, 1);
      const p = w.wakes[0];
      assert.deepEqual([p.status, p.reason, p.bot, p.threadId], ["merge-result", "merge", BOT, THREAD_ID]);
      assert.deepEqual([p.merge.outcome, p.merge.mergeCommit, p.merge.headSha], ["merged", MERGE_COMMIT, HEAD]);
      assert.deepEqual(p.merge.settled, [THREAD_ID]);
      assert.deepEqual(p.merge.deletedScheduledTasks, ["task_deleted"]);
      assert.ok(p.merge.warnings.includes(`Thread ${THREAD_ID}: Could not delete task_held.`));
      assert.equal(p.readNeeded, false);
      assert.match(p.next, /^merged:/);

      await watcher.pass();
      await watcher.pass();
      assert.equal(w.wakes.length, 1, "one wake, never again");
      assert.equal(w.gh.count("pr", "merge"), 1);
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("a thread the bot keeps open (keep-open) is left unsettled: keptOpen in the merge-result wake", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "claude", branch: "feature", prUrls: [pr().url] });
      setKeepOpen(THREAD_ID, true);
      const out = await w.queue();
      assert.deepEqual(out.pending.threads, [THREAD_ID]);
      await w.watcher().pass();
      assert.equal(w.gh.count("pr", "merge"), 1);
      assert.deepEqual(w.settled, [], "not settled");
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.outcome, w.wakes[0].merge.settled, w.wakes[0].merge.keptOpen], ["merged", [], [THREAD_ID]]);
      assert.equal(getThread(THREAD_ID).keepOpen, true);
    });
  });

  it("survives a watcher restart: a new watcher picks the queued merge up, and one stopped mid-merge doesn't merge twice", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      await w.watcher().pass();
      // A new watcher process: only the file carries the merge over.
      w.gh.state.checks = [check("build", "pass")];
      await w.watcher().pass();
      assert.equal(w.gh.count("pr", "merge"), 1);
      assert.equal(w.wakes.length, 1);
    });

    // Stopped after it claimed the merge and gh merged it, before it recorded that.
    const v = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await v.in(async () => {
      await v.queue();
      const realRun = v.gh.run;
      // gh merges it, and the watcher dies before it hears back: that pass never ends.
      v.deps.run = async (cmd, args, opts) => {
        const r = await realRun(cmd, args, opts);
        return args[0] === "pr" && args[1] === "merge" ? new Promise(() => {}) : r;
      };
      v.watcher().pass();
      for (let i = 0; i < 200 && v.gh.count("pr", "merge") === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "merging");
      assert.equal(v.wakes.length, 0);
      v.deps.run = realRun;
      await v.watcher().pass();
      assert.equal(v.gh.count("pr", "merge"), 1, "GitHub says it landed: not merged again");
      assert.equal(v.wakes.length, 1);
      assert.equal(v.wakes[0].merge.outcome, "merged");
    });
  });

  it("refuses to merge a head that moved after it was pinned, and says so in one wake", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      w.gh.state.pr = pr({ headRefOid: NEW_HEAD });
      w.gh.state.checks = [check("build", "pass")];
      await w.watcher().pass();
      assert.equal(w.gh.count("pr", "merge"), 0);
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.outcome, w.wakes[0].merge.reason, w.wakes[0].merge.headNow], ["not-merged", "head-moved", NEW_HEAD]);
      assert.match(w.wakes[0].next, /^not-merged \(head-moved\)/);
      assert.deepEqual(w.settled, []);
    });
  });

  it("--rerun-failed-once re-runs the failed jobs once, waits out the old attempt, then reports the failure with its log and the base's record", async () => {
    const log = Array.from({ length: 60 }, (_, i) => `test\tRun tests\t2026-11-03T09:00:00.0000000Z line ${i}`).join("\n") + "\ntest\tRun tests\t2026-11-03T09:00:01.0000000Z api_key=sk_live_abcdefghijklmnop";
    const w = world({
      ci: {
        checks: [check("Seedcheck", "fail", { run: 900, job: 901, extra: { completedAt: "2026-11-03T08:59:00Z" } })],
        required: ["Seedcheck"],
        logs: { 901: log },
        base: { ["1".repeat(40)]: [{ name: "Seedcheck", conclusion: "failure" }], ["2".repeat(40)]: [{ name: "Seedcheck", conclusion: "success" }] },
      },
    });
    await w.in(async () => {
      await w.queue({}, { "rerun-failed-once": true });
      const watcher = w.watcher();
      await watcher.pass();
      assert.deepEqual(w.gh.calls.filter((c) => c[0] === "run" && c[1] === "rerun"), [["run", "rerun", "900", "-R", REPO, "--failed"]]);
      assert.equal(w.wakes.length, 0, "the re-run is waited for");

      // GitHub still shows the old attempt's failure for a moment: not counted.
      w.tick(MIN);
      await watcher.pass();
      assert.equal(w.wakes.length, 0);

      // The re-run fails too.
      w.gh.state.checks = [check("Seedcheck", "fail", { run: 900, job: 901, extra: { completedAt: new Date(Date.parse("2026-11-03T09:01:30Z")).toISOString() } })];
      w.tick(MIN);
      await watcher.pass();
      assert.equal(w.gh.count("run", "rerun"), 1, "re-run once only");
      assert.equal(w.gh.count("pr", "merge"), 0);
      assert.equal(w.wakes.length, 1);
      const m = w.wakes[0].merge;
      assert.deepEqual([m.outcome, m.reason], ["not-merged", "checks-failed"]);
      assert.deepEqual(m.rerun.runs, ["900"]);
      const f = m.failedChecks[0];
      assert.equal(f.name, "Seedcheck");
      assert.equal(f.logExcerpt.split("\n").length, 40, "the last 40 lines");
      assert.doesNotMatch(f.logExcerpt, /2026-11-03T09|\tRun tests/, "gh's columns are cut off");
      assert.doesNotMatch(f.logExcerpt, /sk_live/, "redacted");
      assert.deepEqual([f.onBase.runs, f.onBase.failed, f.onBase.flaky], [2, 1, true]);
      assert.match(f.onBase.hint, /^flaky on main/);
    });
  });

  it("times out without merging, naming the checks still pending", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue({ timeout: "30" });
      const watcher = w.watcher();
      await watcher.pass();
      w.tick(29 * MIN);
      await watcher.pass();
      assert.equal(w.wakes.length, 0);
      w.tick(2 * MIN);
      await watcher.pass();
      assert.equal(w.gh.count("pr", "merge"), 0);
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.reason, w.wakes[0].merge.pendingChecks, w.wakes[0].merge.timeoutMin], ["timeout", ["build"], 30]);
    });
  });

  it("waits for every check when the base requires none, and reports a conflict without merging", async () => {
    const w = world({ ci: { checks: [check("build", "pass"), check("ui", "pending")], required: [] } });
    await w.in(async () => {
      await w.queue();
      const watcher = w.watcher();
      await watcher.pass();
      assert.equal(w.wakes.length, 0, "no required checks: all of them count");
      w.gh.state.checks = [check("build", "pass"), check("ui", "pass")];
      w.gh.state.pr = pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });
      await watcher.pass();
      assert.equal(w.gh.count("pr", "merge"), 0);
      assert.equal(w.wakes[0].merge.reason, "conflict");
    });
  });

  it("is idempotent for the same head: a second call updates the waiting merge, another bot is refused, and --cancel drops it", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      const again = await w.queue({ method: "squash" });
      assert.deepEqual([again.queued, again.updated, again.repinned], [true, true, undefined]);
      const all = readPendingMerges();
      assert.equal(Object.keys(all).length, 1);
      assert.deepEqual([all[`${REPO}#7`].method, all[`${REPO}#7`].headSha], ["squash", HEAD]);

      const other = await refusal(() => mergeWhenGreen({ values: { bot: "GuideBot", pr: "7", repo: REPO }, flags: {}, lists: {} }, "merge-when-green", w.deps));
      assert.equal(other.code, "merge-already-pending");
      assert.equal(other.hint, "That merge belongs to another bot: leave it to that bot, or ask the user.");
      const otherCancel = await refusal(() => mergeWhenGreen({ values: { bot: "GuideBot", pr: "7", repo: REPO }, flags: { cancel: true }, lists: {} }, "merge-when-green", w.deps));
      assert.deepEqual([otherCancel.code, otherCancel.hint], ["merge-already-pending", other.hint]);

      const cancelled = await mergeWhenGreen({ values: { bot: BOT, pr: "7" }, flags: { cancel: true }, lists: {} }, "merge-when-green", w.deps);
      assert.equal(cancelled.cancelled, true);
      assert.deepEqual(readPendingMerges(), {});
      await w.watcher().pass();
      assert.equal(w.wakes.length, 0);
    });
  });

  it("a second call after the head moved is refused (head-moved), leaves the queued merge untouched, and that merge still ends in the head-moved wake", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue({ timeout: "60" });
      const before = readPendingMerges();
      w.gh.state.pr = pr({ headRefOid: NEW_HEAD });
      const moved = await refusal(() => w.queue({ method: "squash", timeout: "600" }));
      assert.equal(moved.code, "head-moved");
      assert.deepEqual([moved.details.pinnedSha, moved.details.headSha], [HEAD, NEW_HEAD]);
      assert.match(moved.message, /--repin/);
      assert.match(moved.message, /ends with a head-moved wake/, "says what happens to the queued merge (review fix)");
      assert.match(moved.message, new RegExp(`${HEAD.slice(0, 12)}.*${NEW_HEAD.slice(0, 12)}`));
      assert.deepEqual(readPendingMerges(), before, "nothing changed: not the pin, the method or the timeout");

      w.gh.state.checks = [check("build", "pass")];
      await w.watcher().pass();
      assert.equal(w.gh.count("pr", "merge"), 0, "the new head is never merged without --repin");
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.reason, w.wakes[0].merge.headSha, w.wakes[0].merge.headNow], ["head-moved", HEAD, NEW_HEAD]);
    });
  });

  it("--repin replaces the pin with the new head, which is then merged", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      w.gh.state.pr = pr({ headRefOid: NEW_HEAD });
      const out = await w.queue({}, { repin: true });
      assert.deepEqual([out.updated, out.repinned, out.pending.headSha], [true, { from: HEAD, to: NEW_HEAD }, NEW_HEAD]);
      w.gh.state.checks = [check("build", "pass")];
      await w.watcher().pass();
      assert.deepEqual(w.gh.calls.find((c) => c[0] === "pr" && c[1] === "merge").slice(-2), ["--match-head-commit", NEW_HEAD]);
      assert.equal(w.wakes[0].merge.outcome, "merged");
    });
  });

  it("the pin still holds after the head-moved wake went out: a call on the new head needs --repin (review fix)", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      w.gh.state.pr = pr({ headRefOid: NEW_HEAD });
      await w.watcher().pass();
      assert.equal(w.wakes[0].merge.reason, "head-moved");
      assert.deepEqual(readPendingMerges(), {}, "the merge is over");
      const again = await refusal(() => w.queue());
      assert.deepEqual([again.code, again.details.pinnedSha, again.details.headSha], ["head-moved", HEAD, NEW_HEAD]);
      assert.equal(w.gh.count("repo", "view"), 1, "refused before the slower checks");
      const out = await w.queue({}, { repin: true });
      assert.deepEqual(out.repinned, { from: HEAD, to: NEW_HEAD });
      // Approved and queued: a later call on that head is a plain update.
      const update = await w.queue();
      assert.equal(update.updated, true);
    });
  });

  it("--repin replaces a head-moved merge whose wake hasn't gone out yet, and says when it had nothing to replace (review fix)", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      const first = await w.queue({}, { repin: true });
      assert.match(first.warnings.join(" "), /nothing to replace/);
      w.gh.state.pr = pr({ headRefOid: NEW_HEAD });
      w.deliver.result = () => ({ ok: false, attempts: 4, error: "HTTP 503" });
      await w.watcher().pass();
      assert.equal(readPendingMerges()[`${REPO}#7`].stage, "done");
      assert.equal((await refusal(() => w.queue())).code, "head-moved");
      const out = await w.queue({}, { repin: true });
      assert.deepEqual([out.queued, out.repinned, out.pending.stage], [true, { from: HEAD, to: NEW_HEAD }, "waiting"]);
      const cancel = await mergeWhenGreen({ values: { bot: BOT, pr: "7" }, flags: { cancel: true, repin: true }, lists: {} }, "merge-when-green", w.deps);
      assert.match(cancel.warnings.join(" "), /--repin does nothing with --cancel/);
    });
  });

  it("a merge already under way can't be cancelled", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      w.deliver.result = () => ({ ok: false, attempts: 4, error: "HTTP 503" });
      await w.watcher().pass();
      const out = await mergeWhenGreen({ values: { bot: BOT, pr: "7" }, flags: { cancel: true }, lists: {} }, "merge-when-green", w.deps);
      assert.deepEqual([out.cancelled, out.pending.stage], [false, "done"]);
    });
  });

  it("refuses inside a dispatched thread and a method the repository turned off, queueing nothing", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], allowed: ["squash"] } });
    await w.in(async () => {
      const off = await refusal(() => w.queue({ method: "merge" }));
      assert.equal(off.code, "merge-method-not-allowed");
      w.deps.env = { GROKBOT_DISPATCHER_THREAD: THREAD_ID };
      const inside = await refusal(() => w.queue({ method: "squash" }));
      assert.equal(inside.code, "merge-in-thread");
      assert.deepEqual(readPendingMerges(), {});
    });
  });

  it("refuses a closed or draft PR", async () => {
    const w = world({ ci: { pr: pr({ isDraft: true }) } });
    await w.in(async () => {
      const draft = await refusal(() => w.queue());
      assert.equal(draft.code, "pr-not-open");
      assert.equal(draft.hint, "`pr-status --pr <n> --bot <id> --repo-path <path>` shows its state; a draft, closed or merged PR is the user's call.");
    });
  });

  it("an undelivered wake is tried on later passes, then dropped; --restart-watcher restarts only after the wake is out", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      await w.queue({}, { "restart-watcher": true });
      w.deliver.result = () => ({ ok: false, attempts: 4, error: "HTTP 503" });
      const watcher = w.watcher();
      await watcher.pass();
      assert.equal(w.restarts.length, 0, "no restart before the bot is told");
      w.deliver.result = () => ({ ok: true, attempts: 1 });
      await watcher.pass();
      assert.equal(w.wakes.length, 1);
      assert.equal(w.wakes[0].merge.restartWatcher, true);
      assert.equal(w.restarts.length, 1);
      assert.equal(w.gh.count("pr", "merge"), 1);
    });

    const v = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await v.in(async () => {
      await v.queue();
      v.deliver.result = () => ({ ok: false, attempts: 4, error: "HTTP 503" });
      const watcher = v.watcher();
      for (let i = 0; i < MAX_WAKE_TRIES + 2; i++) await watcher.pass();
      assert.deepEqual(readPendingMerges(), {}, "dropped after the last try");
      assert.equal(v.gh.count("pr", "merge"), 1);
    });
  });

  it("settles the thread given with --thread (by a short id), not the one found by branch, and only one of the bot's own", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    w.deps.resolveThread = async (raw) => ({ threadId: raw === "f00daaaa" ? OTHER_THREAD_ID : raw });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", branch: "feature", prUrls: [pr().url] });
      upsertThread({ bot: BOT, threadId: OTHER_THREAD_ID, backend: "t3", branch: "other" });
      upsertThread({ bot: "GuideBot", threadId: "th_guide", backend: "t3", branch: "feature" });
      const theirs = await refusal(() => w.queue({ thread: "th_guide" }));
      assert.match(theirs.message, /not one of this bot's threads/, "another bot's thread is refused (review fix)");
      const out = await w.queue({ thread: "f00daaaa" });
      assert.deepEqual(out.pending.threads, [OTHER_THREAD_ID]);
      await w.watcher().pass();
      assert.deepEqual(w.settled, [OTHER_THREAD_ID]);
      assert.equal(w.wakes[0].threadId, OTHER_THREAD_ID);
    });
  });

  it("finds the owning thread only among the repository's own worktrees when given --repo-path", async () => {
    const r = makeRepos();
    const other = makeRepos();
    const w = world({ home: r.home, ci: { checks: [check("build", "pass")], required: ["build"] } });
    w.deps.cwd = r.root;
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: other.wt, branch: "feature" });
      upsertThread({ bot: BOT, threadId: OTHER_THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      const out = await mergeWhenGreen({ values: { bot: BOT, pr: "7", "repo-path": r.app }, flags: {}, lists: {} }, "merge-when-green", w.deps);
      assert.deepEqual(out.pending.threads, [OTHER_THREAD_ID]);
    });
  });

  it("with only --repo, a thread on a branch of the same name in another repository is not the PR's (review fix)", async () => {
    const r = makeRepos();
    const other = makeRepos();
    gitIn(r.app, "remote", "set-url", "origin", `https://github.com/${REPO}.git`);
    gitIn(other.app, "remote", "set-url", "origin", "https://github.com/example/other.git");
    const w = world({ home: r.home, ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", worktreePath: other.wt, branch: "feature" });
      upsertThread({ bot: BOT, threadId: OTHER_THREAD_ID, backend: "t3", worktreePath: r.wt, branch: "feature" });
      const out = await w.queue();
      assert.deepEqual(out.pending.threads, [OTHER_THREAD_ID]);
    });
  });

  it("a merge cancelled and queued again gets a revision the old one never had, so a pass about the old one can't claim it (review fix)", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      // The revision is what the watcher's compare-and-set checks: read through the module's reader.
      const first = readPendingMerges()[`${REPO}#7`].rev;
      await mergeWhenGreen({ values: { bot: BOT, pr: "7" }, flags: { cancel: true }, lists: {} }, "merge-when-green", w.deps);
      await w.queue();
      assert.ok(readPendingMerges()[`${REPO}#7`].rev > first);
    });
  });

  it("waits while GitHub says BLOCKED with the checks green, merges once it clears, and reports not-mergeable after the grace (review fix)", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: [], pr: pr({ mergeStateStatus: "BLOCKED" }) } });
    await w.in(async () => {
      await w.queue();
      const watcher = w.watcher();
      await watcher.pass();
      assert.equal(w.gh.count("pr", "merge"), 0);
      w.tick(5 * MIN);
      w.gh.state.pr = pr({ mergeStateStatus: "CLEAN" });
      await watcher.pass();
      assert.equal(w.gh.count("pr", "merge"), 1);
      assert.equal(w.wakes[0].merge.outcome, "merged");
    });
    const v = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ mergeStateStatus: "BLOCKED" }) } });
    await v.in(async () => {
      await v.queue();
      const watcher = v.watcher();
      await watcher.pass();
      v.tick(BLOCKED_GRACE_MS);
      await watcher.pass();
      assert.equal(v.gh.count("pr", "merge"), 0);
      assert.deepEqual([v.wakes[0].merge.reason, v.wakes[0].merge.mergeStateStatus], ["not-mergeable", "BLOCKED"]);
    });
  });

  it("a re-run used on one head is offered again after the merge is re-queued on a new head, and kept when the merge is updated mid-re-run (review fix)", async () => {
    const failing = (completedAt) => [check("Seedcheck", "fail", { run: 900, job: 901, extra: { completedAt } })];
    const w = world({ ci: { checks: failing("2026-11-03T08:59:00Z"), required: ["Seedcheck"] } });
    await w.in(async () => {
      await w.queue({}, { "rerun-failed-once": true });
      // The bot updates the queued merge (same head) while the watcher is starting the re-run.
      const realRun = w.gh.run;
      let requeued = false;
      w.deps.run = async (cmd, args, opts) => {
        if (!requeued && args[0] === "run" && args[1] === "rerun") {
          requeued = true;
          await w.queue({}, { "rerun-failed-once": true });
        }
        return realRun(cmd, args, opts);
      };
      const watcher = w.watcher();
      await watcher.pass();
      assert.equal(w.gh.count("run", "rerun"), 1);
      w.tick(MIN);
      await watcher.pass();
      assert.equal(w.gh.count("run", "rerun"), 1, "the re-run was recorded: not started again");

      // A new head: its first failure gets the re-run asked for.
      w.gh.state.pr = pr({ headRefOid: NEW_HEAD });
      await w.queue({}, { "rerun-failed-once": true, repin: true });
      w.tick(MIN);
      w.gh.state.checks = failing(new Date(Date.parse("2026-11-03T09:01:30Z")).toISOString());
      await watcher.pass();
      assert.equal(w.gh.count("run", "rerun"), 2);
      assert.equal(w.wakes.length, 0);
    });
  });

  it("never settles a T3 thread in a project's own folder (T3 does), and gives a re-pinned head's CI the no-checks grace (review fix)", async () => {
    const w = world({ ci: { checks: [check("build", "pending")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "t3", branch: "feature", prUrls: [pr().url] });
      const out = await w.queue();
      assert.deepEqual(out.pending.threads, []);
      const watcher = w.watcher();
      await watcher.pass();
      w.tick(10 * MIN);
      // A fix is pushed and the merge queued again; its CI hasn't shown up yet.
      w.gh.state.pr = pr({ headRefOid: NEW_HEAD });
      w.gh.state.checks = [];
      await w.queue({}, { repin: true });
      await watcher.pass();
      assert.equal(w.gh.count("pr", "merge"), 0, "no checks yet on the new head: waited for");
      w.tick(6 * MIN);
      await watcher.pass();
      assert.equal(w.gh.count("pr", "merge"), 1, "no CI after the grace: taken as green");
    });
  });

  it("a BLOCKED spell that cleared doesn't use up the grace of a later one (review fix)", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ mergeStateStatus: "BLOCKED" }) } });
    await w.in(async () => {
      await w.queue();
      const watcher = w.watcher();
      await watcher.pass();
      w.gh.state.checks = [check("build", "pending")];
      w.gh.state.pr = pr();
      w.tick(MIN);
      await watcher.pass();
      w.tick(30 * MIN);
      w.gh.state.checks = [check("build", "pass")];
      w.gh.state.pr = pr({ mergeStateStatus: "BLOCKED" });
      await watcher.pass();
      assert.equal(w.wakes.length, 0, "a new BLOCKED spell starts its own grace");
    });
  });

  it("a watcher stopped mid-merge with the PR still open tells the bot instead of merging again (review fix)", async () => {
    const v = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await v.in(async () => {
      await v.queue();
      const realRun = v.gh.run;
      // gh is asked, and the watcher dies before the answer; GitHub queued it (the PR stays open).
      v.deps.run = async (cmd, args, opts) => (args[0] === "pr" && args[1] === "merge" ? new Promise(() => {}) : realRun(cmd, args, opts));
      v.watcher().pass();
      for (let i = 0; i < 200 && readPendingMerges()[`${REPO}#7`]?.stage !== "merging"; i++) await new Promise((r) => setTimeout(r, 5));
      v.deps.run = realRun;
      await v.watcher().pass();
      assert.equal(v.gh.count("pr", "merge"), 0, "not asked again");
      assert.equal(v.wakes[0].merge.outcome, "unknown");
      assert.match(v.wakes[0].next, /^merge-unknown/);
    });
  });

  it("a gh pr merge that fails after GitHub merged it is reported merged, and settles and syncs (review fix)", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "claude", branch: "feature", prUrls: [pr().url] });
      await w.queue({}, {}, { sync: [w.home] });
      const realRun = w.gh.run;
      // gh times out after GitHub took the merge.
      w.deps.run = async (cmd, args, opts) => {
        const r = await realRun(cmd, args, opts);
        return args[0] === "pr" && args[1] === "merge" ? { ...r, code: null, timedOut: true } : r;
      };
      await w.watcher().pass();
      assert.equal(w.wakes[0].merge.outcome, "merged");
      assert.deepEqual(w.settled, [THREAD_ID]);
      assert.deepEqual(w.synced, [w.home]);
    });
  });

  it("a merge stopped mid-way whose PR GitHub can't be read gives up at the timeout and tells the bot (review fix)", async () => {
    const v = world({ ci: { checks: [check("build", "pass")], required: ["build"] } });
    await v.in(async () => {
      await v.queue({ timeout: "30" });
      const realRun = v.gh.run;
      v.deps.run = async (cmd, args, opts) => (args[0] === "pr" && args[1] === "merge" ? new Promise(() => {}) : realRun(cmd, args, opts));
      v.watcher().pass();
      for (let i = 0; i < 200 && readPendingMerges()[`${REPO}#7`]?.stage !== "merging"; i++) await new Promise((r) => setTimeout(r, 5));
      v.deps.run = async (cmd, args, opts) => (cmd === "gh" ? { code: 1, stdout: "", stderr: "HTTP 401", timedOut: false, ms: 1 } : realRun(cmd, args, opts));
      const watcher = v.watcher();
      await watcher.pass();
      assert.equal(v.wakes.length, 0, "tried again until the timeout");
      v.tick(31 * MIN);
      await watcher.pass();
      assert.equal(v.wakes.length, 1);
      assert.equal(v.wakes[0].merge.outcome, "unknown");
    });
  });

  it("a BLOCKED spell is over while GitHub works out mergeability, so a later one gets its whole grace (review fix)", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ mergeStateStatus: "BLOCKED" }) } });
    await w.in(async () => {
      await w.queue();
      const watcher = w.watcher();
      await watcher.pass();
      w.gh.state.pr = pr({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" });
      w.tick(MIN);
      await watcher.pass();
      w.tick(20 * MIN);
      w.gh.state.pr = pr({ mergeStateStatus: "BLOCKED" });
      await watcher.pass();
      assert.equal(w.wakes.length, 0);
    });
  });
});

describe("merge-when-green retries a cancel and a race with the base once", () => {
  const cancelled = (completedAt) => check("build", "cancel", { run: 900, job: 901, extra: { completedAt } });

  it("only cancelled checks: their whole runs re-run once, the merge goes ahead once they pass", async () => {
    const w = world({ ci: { checks: [cancelled("2026-11-03T08:59:00Z")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      const watcher = w.watcher();
      await watcher.pass();
      assert.deepEqual(w.gh.calls.filter((c) => c[0] === "run" && c[1] === "rerun"), [["run", "rerun", "900", "-R", REPO]], "the whole run, not --failed");
      assert.equal(w.wakes.length, 0);
      assert.ok(w.logs.some((l) => l.event === "merge-rerun" && l.reason === "cancelled"));
      w.gh.state.checks = [check("build", "pass")];
      w.tick(MIN);
      await watcher.pass();
      assert.equal(w.wakes.length, 1);
      assert.equal(w.wakes[0].merge.outcome, "merged");
      assert.equal(w.wakes[0].merge.rerun.reason, "cancelled");
    });
  });

  it("cancelled again after the re-run, or a failure among the cancels, wakes the bot; --no-rerun-cancelled wakes at once", async () => {
    const w = world({ ci: { checks: [cancelled("2026-11-03T08:59:00Z")], required: ["build"] } });
    await w.in(async () => {
      await w.queue();
      const watcher = w.watcher();
      await watcher.pass();
      w.gh.state.checks = [cancelled("2026-11-03T09:01:30Z")];
      w.tick(2 * MIN);
      await watcher.pass();
      assert.equal(w.gh.count("run", "rerun"), 1, "once only");
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.reason, w.wakes[0].merge.rerun.reason], ["checks-failed", "cancelled"]);
    });
    const mixed = world({ ci: { checks: [cancelled("2026-11-03T08:59:00Z"), check("test", "fail", { run: 901, job: 902 })], required: ["build", "test"] } });
    await mixed.in(async () => {
      await mixed.queue();
      await mixed.watcher().pass();
      assert.equal(mixed.gh.count("run", "rerun"), 0, "a real failure is not re-run without --rerun-failed-once");
      assert.equal(mixed.wakes[0].merge.reason, "checks-failed");
    });
    const off = world({ ci: { checks: [cancelled("2026-11-03T08:59:00Z")], required: ["build"] } });
    await off.in(async () => {
      const out = await off.queue({}, { "no-rerun-cancelled": true });
      assert.equal(out.pending.rerunCancelled, false);
      await off.watcher().pass();
      assert.equal(off.gh.count("run", "rerun"), 0);
      assert.equal(off.wakes[0].merge.reason, "checks-failed");
    });
  });

  it("a PR behind its base gets the base merged in, is pinned to that merge, and merges it once its checks pass", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ mergeStateStatus: "BEHIND" }) } });
    await w.in(async () => {
      await w.queue();
      const watcher = w.watcher();
      await watcher.pass();
      const update = w.gh.calls.filter((c) => c[0] === "api" && c.some((x) => /update-branch$/.test(x)));
      assert.equal(update.length, 1);
      assert.ok(update[0].includes(`expected_head_sha=${HEAD}`), "guarded by the pinned head");
      assert.equal(w.gh.count("pr", "merge"), 0);
      assert.ok(w.logs.some((l) => l.event === "merge-base-update" && l.from === HEAD));

      w.tick(MIN);
      await watcher.pass();
      assert.ok(w.logs.some((l) => l.event === "merge-repinned" && l.to === UPDATED_HEAD), "the merge GitHub made is pinned, not head-moved");
      assert.equal(w.wakes.length, 0);

      w.tick(MIN);
      await watcher.pass();
      const merge = w.gh.calls.find((c) => c[0] === "pr" && c[1] === "merge");
      assert.equal(merge[merge.indexOf("--match-head-commit") + 1], UPDATED_HEAD);
      assert.equal(w.wakes.length, 1);
      const m = w.wakes[0].merge;
      assert.deepEqual([m.outcome, m.headSha, m.baseUpdate.from, m.baseUpdate.to], ["merged", UPDATED_HEAD, HEAD, UPDATED_HEAD]);
    });
  });

  it("a second call while the base update is under way keeps it, so the merge GitHub made is still pinned (review fix)", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ mergeStateStatus: "BEHIND" }), updateBranchLag: 1 } });
    await w.in(async () => {
      await w.queue();
      const watcher = w.watcher();
      await watcher.pass();
      const out = await w.queue({ timeout: "240" });
      assert.equal(out.updated, true);
      w.tick(MIN);
      await watcher.pass();
      w.tick(MIN);
      await watcher.pass();
      w.tick(MIN);
      await watcher.pass();
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.outcome, w.wakes[0].merge.headSha], ["merged", UPDATED_HEAD]);
    });
  });

  it("a merge past its timeout never updates the branch (review fix)", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ mergeStateStatus: "BEHIND" }) } });
    await w.in(async () => {
      await w.queue({ timeout: "30" });
      w.tick(31 * MIN);
      await w.watcher().pass();
      assert.equal(w.gh.calls.filter((c) => c[0] === "api").length, 0);
      assert.equal(w.wakes[0].merge.reason, "timeout");
    });
  });

  it("--rerun-failed-once still re-runs a real failure after the automatic re-run of cancelled checks (review fix)", async () => {
    const w = world({ ci: { checks: [cancelled("2026-11-03T08:59:00Z")], required: ["build"] } });
    await w.in(async () => {
      await w.queue({}, { "rerun-failed-once": true });
      const watcher = w.watcher();
      await watcher.pass();
      w.gh.state.checks = [check("build", "fail", { run: 900, job: 901, extra: { completedAt: "2026-11-03T09:01:30Z" } })];
      w.tick(2 * MIN);
      await watcher.pass();
      assert.deepEqual(w.gh.calls.filter((c) => c[0] === "run" && c[1] === "rerun").map((c) => c.includes("--failed")), [false, true]);
      assert.equal(w.wakes.length, 0);
    });
  });

  it("a merge of the base someone pushed themselves, or one GitHub made of another branch, is still head-moved (review fix)", async () => {
    // Committed by someone, not GitHub; or GitHub's merge (web-flow) of the pinned head and a commit not on the base.
    for (const ci of [{ committers: { [UPDATED_HEAD]: "alex" } }, { updateBranchLag: 99 }]) {
      const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ mergeStateStatus: "BEHIND" }), ...ci } });
      await w.in(async () => {
        await w.queue();
        const watcher = w.watcher();
        await watcher.pass();
        if (ci.updateBranchLag) {
          w.gh.state.pr = pr({ headRefOid: UPDATED_HEAD });
          w.gh.state.parents[UPDATED_HEAD] = [HEAD, NEW_HEAD];
        }
        w.tick(MIN);
        await watcher.pass();
        assert.equal(w.gh.count("pr", "merge"), 0);
        assert.deepEqual([w.wakes[0].merge.reason, w.wakes[0].merge.headNow], ["head-moved", UPDATED_HEAD]);
      });
    }
  });

  it("someone else's push after the base update is still head-moved", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ mergeStateStatus: "BEHIND" }), updateBranchLag: 99 } });
    await w.in(async () => {
      await w.queue();
      const watcher = w.watcher();
      await watcher.pass();
      w.gh.state.pr = pr({ headRefOid: NEW_HEAD });
      w.tick(MIN);
      await watcher.pass();
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.reason, w.wakes[0].merge.headNow], ["head-moved", NEW_HEAD]);
    });
  });

  it("a merge that loses a race to the base merges the base in and tries again once; losing again wakes the bot", async () => {
    const raced = "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)";
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], mergeError: raced } });
    await w.in(async () => {
      await w.queue();
      const watcher = w.watcher();
      await watcher.pass();
      assert.equal(w.gh.count("pr", "merge"), 1);
      assert.equal(w.wakes.length, 0, "not woken: retried");
      assert.ok(w.logs.some((l) => l.event === "merge-retry" && l.from === HEAD));
      w.tick(MIN);
      await watcher.pass();
      w.tick(MIN);
      await watcher.pass();
      assert.equal(w.gh.count("pr", "merge"), 2);
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.reason, w.wakes[0].merge.baseUpdate.to], ["merge-failed", UPDATED_HEAD]);
    });
    const ok = world({ ci: { checks: [check("build", "pass")], required: ["build"], mergeError: raced } });
    await ok.in(async () => {
      await ok.queue();
      const watcher = ok.watcher();
      await watcher.pass();
      ok.gh.state.mergeError = undefined;
      ok.tick(MIN);
      await watcher.pass();
      ok.tick(MIN);
      await watcher.pass();
      assert.equal(ok.wakes.length, 1);
      assert.deepEqual([ok.wakes[0].merge.outcome, ok.wakes[0].merge.headSha], ["merged", UPDATED_HEAD]);
    });
  });

  it("a base update that conflicts wakes the bot; any other refusal and --no-update-branch never update the branch", async () => {
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ mergeStateStatus: "BEHIND" }), updateBranchError: "HTTP 422: merge conflict between base and head" } });
    await w.in(async () => {
      await w.queue();
      await w.watcher().pass();
      assert.equal(w.wakes.length, 1);
      assert.deepEqual([w.wakes[0].merge.reason, w.wakes[0].merge.baseUpdate.failed], ["conflict", true]);
      assert.equal(w.gh.count("pr", "merge"), 0);
    });
    const other = world({ ci: { checks: [check("build", "pass")], required: ["build"], mergeError: "Required status check is expected" } });
    await other.in(async () => {
      await other.queue();
      await other.watcher().pass();
      assert.equal(other.gh.calls.filter((c) => c[0] === "api").length, 0);
      assert.equal(other.wakes[0].merge.reason, "merge-failed");
    });
    const off = world({ ci: { checks: [check("build", "pass")], required: ["build"], pr: pr({ mergeStateStatus: "BEHIND" }), mergeError: "Pull request is not up to date with the base branch" } });
    await off.in(async () => {
      const out = await off.queue({}, { "no-update-branch": true });
      assert.equal(out.pending.updateBranch, false);
      await off.watcher().pass();
      assert.equal(off.gh.calls.filter((c) => c[0] === "api").length, 0);
      assert.equal(off.wakes[0].merge.reason, "merge-failed");
    });
  });
});

describe("merge-when-green in a wake group", () => {
  /** A lane whose core puts both threads in group `g1`, still working while `waiting` says so. */
  const groupLane = (state) => ({ core: { mergeGroupOf: (tid) => ([THREAD_ID, OTHER_THREAD_ID].includes(tid) ? { name: "g1", members: [THREAD_ID, OTHER_THREAD_ID], waiting: state.waiting, holdMs: 30 * MIN } : null) } });

  it("a group member's merge waits while the group works, then the group's merges go out in one wake", async () => {
    const state = { waiting: true };
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] }, lanes: () => [groupLane(state)] });
    w.deps.resolveThread = async (raw) => ({ threadId: raw });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "claude", branch: "one" });
      upsertThread({ bot: BOT, threadId: OTHER_THREAD_ID, backend: "claude", branch: "two" });
      await w.queue({ thread: THREAD_ID });
      const watcher = w.watcher();
      await watcher.pass();
      assert.equal(w.gh.count("pr", "merge"), 1);
      assert.equal(w.wakes.length, 0, "held: the group still works");
      assert.ok(w.logs.some((l) => l.event === "merge-wake-group-held" && l.group === "g1"));

      // The other thread's PR (the same fake PR, numbered 8) merges too, and the group is done.
      w.gh.state.pr = pr();
      await w.queue({ pr: "8", thread: OTHER_THREAD_ID });
      state.waiting = false;
      w.tick(MIN);
      await watcher.pass();
      assert.equal(w.wakes.length, 1, "one wake for both");
      const p = w.wakes[0];
      assert.deepEqual(p.group, { name: "g1" });
      assert.deepEqual(p.merges.map((m) => m.pr).sort(), [7, 8]);
      assert.ok(w.logs.some((l) => l.event === "merge-wake-group-sent"));
      assert.match(wakeHints(p).next, /^merged: 2 PRs of group g1/);
    });
  });

  it("a held merge goes out on its own once the group's hold runs out", async () => {
    const state = { waiting: true };
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] }, lanes: () => [groupLane(state)] });
    w.deps.resolveThread = async (raw) => ({ threadId: raw });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "claude", branch: "one" });
      await w.queue({ thread: THREAD_ID });
      const watcher = w.watcher();
      await watcher.pass();
      assert.equal(w.wakes.length, 0);
      w.tick(31 * MIN);
      await watcher.pass();
      assert.equal(w.wakes.length, 1);
      assert.equal(Object.hasOwn(w.wakes[0], "merges"), false);
    });
  });

  it("a group wake whose response was lost on a deduping connector is retried whole, never one merge at a time (review fix)", async () => {
    const state = { waiting: false };
    const w = world({ ci: { checks: [check("build", "pass")], required: ["build"] }, lanes: () => [groupLane(state)], bot: { type: "openbot", url: "https://example.com/hook" } });
    w.deps.resolveThread = async (raw) => ({ threadId: raw });
    const sent = [];
    let lost = true;
    w.deliver.result = () => (lost ? ((lost = false), { ok: false, uncertain: true, error: "socket hang up" }) : { ok: true, attempts: 1 });
    await w.in(async () => {
      upsertThread({ bot: BOT, threadId: THREAD_ID, backend: "claude", branch: "one" });
      upsertThread({ bot: BOT, threadId: OTHER_THREAD_ID, backend: "claude", branch: "two" });
      await w.queue({ thread: THREAD_ID });
      state.waiting = true;
      const watcher = w.watcher();
      await watcher.pass();
      w.gh.state.pr = pr();
      await w.queue({ pr: "8", thread: OTHER_THREAD_ID });
      state.waiting = false;
      w.tick(MIN);
      await watcher.pass();
      assert.equal(w.wakes.length, 0, "the first try's response was lost");
      assert.ok(w.logs.some((l) => l.event === "merge-wake-uncertain" && l.retry === "group"));
      w.tick(MIN);
      await watcher.pass();
      await watcher.pass();
      sent.push(...w.wakes);
      assert.equal(sent.length, 1, "one retry, carrying both");
      assert.deepEqual(sent[0].merges.map((m) => m.pr).sort(), [7, 8]);
      assert.deepEqual(readPendingMerges(), {});
    });
  });
});

describe("merge-result wake hints", () => {
  it("needs no read and says what to do", () => {
    assert.deepEqual(wakeHints({ status: "merge-result", merge: { outcome: "not-merged", reason: "timeout" } }), { readNeeded: false, readNote: "Complete: this wake holds everything needed to act. No read is needed.", next: "not-merged (timeout): tell the user, fix or retry" });
  });
});
