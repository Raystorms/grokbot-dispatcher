import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { spawnSync as realSpawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateWorktreeReuse, explainBotWorktrees, planBotWorktree } from "../lib/worktree/plan.js";
import { findMergedPullRequestAtHead } from "../lib/worktree/git-runner.js";
import { runWorktreeCommand } from "../lib/worktree/command.js";
import { consumeWorktreeClaim } from "../lib/state/worktree-claims.js";
import { resolveBusyWorktreePaths, worktreeHolders } from "../lib/backend/t3/worktree-busy.js";
import { normalizePathNative } from "../lib/worktree/paths.js";
import { upsertThread } from "../lib/state/thread-store.js";

const real = (p) => realpathSync.native(p);
const execFileSyncResult = (cmd, args, opts) => realSpawnSync(cmd, args, opts);
/** Real git, except that `git switch` fails (as when another process changed the worktree). */
const failingSwitch = (cmd, args, opts) =>
  cmd === "git" && args[0] === "switch" ? { status: 1, stdout: "", stderr: "switch refused" } : realSpawnSync(cmd, args, opts);
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function commit(cwd, file, text, msg) {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", msg);
}

/** A clone of a bare origin with `main` pushed and origin/HEAD set. */
function repo() {
  const root = mkdtempSync(path.join(tmpdir(), "gd-released-"));
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, work);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git(work, "config", k, v);
  commit(work, "a.txt", "one\n", "base");
  git(work, "push", "-q", "origin", "main");
  git(work, "remote", "set-head", "origin", "main");
  return { root, work };
}

async function withHome(fn) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-home-"));
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("worktrees left by settled threads", () => {
  it("are reused with uncommitted changes reverted and commits kept on a branch (real git)", async () => {
    const { root, work } = repo();
    // Worktree 1: a branch with an unmerged commit, a changed file and an untracked one.
    const wt1 = path.join(root, "work-wt-grok-1");
    git(work, "worktree", "add", "-q", "-b", "feature/a", wt1, "origin/main");
    commit(wt1, "b.txt", "a\n", "unmerged on a branch");
    // Pushed but never merged: `branch -d` would take it (it is merged into its upstream).
    git(wt1, "push", "-qu", "origin", "feature/a");
    const branchSha = git(wt1, "rev-parse", "HEAD");
    writeFileSync(path.join(wt1, "a.txt"), "changed\n");
    writeFileSync(path.join(wt1, "scratch.txt"), "untracked\n");
    // Worktree 2: a detached HEAD with a commit no ref has.
    const wt2 = path.join(root, "work-wt-grok-2");
    git(work, "worktree", "add", "-q", "--detach", wt2, "origin/main");
    commit(wt2, "c.txt", "c\n", "unmerged, detached");
    const detachedSha = git(wt2, "rev-parse", "HEAD");

    const released = new Set([normalizePathNative(real(wt1)), normalizePathNative(real(wt2))]);
    const resolveBusy = async () => ({ busyPaths: new Set(), heldPaths: new Set(), releasedPaths: released, threadsChecked: true, pathReasons: new Map(), t3Reachable: true });

    await withHome(async () => {
      const explained = await runWorktreeCommand({ botId: "grok", worktreeTag: "grok", repoPath: work, explainOnly: true }, { resolveBusy });
      assert.deepEqual(explained.worktrees.map((w) => w.reusable), [true, true]);
      assert.deepEqual(explained.worktrees[0].discard, { dirty: true, unmergedCommits: true });
      assert.match(explained.worktrees[0].reason, /every thread on it is settled/);

      const first = await runWorktreeCommand({ botId: "grok", worktreeTag: "grok", repoPath: work, branch: "feature/next" }, { resolveBusy });
      assert.equal(first.action, "reuse");
      assert.equal(real(first.path), real(wt1));
      assert.deepEqual(first.reusedDiscarded, { dirty: true, unmergedCommits: true });
      assert.equal(git(wt1, "branch", "--show-current"), "feature/next");
      assert.equal(git(wt1, "status", "--porcelain"), "");
      assert.equal(existsSync(path.join(wt1, "scratch.txt")), false);
      // The old branch keeps its commit (`branch -d` refuses an unmerged branch).
      assert.equal(git(work, "rev-parse", "refs/heads/feature/a"), branchSha);
      consumeWorktreeClaim("grok", first.path);

      // Worktree 1 is clean and merged now, so it would come first: a thread is working there.
      const wt1Busy = async () => ({ ...(await resolveBusy()), busyPaths: new Set([normalizePathNative(real(wt1))]) });
      const second = await runWorktreeCommand({ botId: "grok", worktreeTag: "grok", repoPath: work, branch: "feature/later" }, { resolveBusy: wt1Busy });
      assert.equal(real(second.path), real(wt2));
      assert.equal(git(wt2, "branch", "--show-current"), "feature/later");
      // The detached commit got a branch before the switch.
      assert.equal(git(work, "rev-parse", `refs/heads/saved/work-wt-grok-2-${detachedSha.slice(0, 8)}`), detachedSha);
    });
  });

  it("a clean detached worktree on a merged commit is reused by the command, not only planned (real git)", async () => {
    const { root, work } = repo();
    const wt1 = path.join(root, "work-wt-grok-1");
    git(work, "worktree", "add", "-q", "--detach", wt1, "origin/main");
    await withHome(async () => {
      const out = await runWorktreeCommand({ botId: "grok", worktreeTag: "grok", repoPath: work, branch: "feature/next" }, {});
      assert.equal(out.action, "reuse");
      assert.equal(real(out.path), real(wt1));
      assert.equal(out.reusedDiscarded, undefined);
    });
  });

  it("nothing is reverted when a thread takes the worktree while it is being prepared (real git)", async () => {
    const { root, work } = repo();
    const wt1 = path.join(root, "work-wt-grok-1");
    git(work, "worktree", "add", "-q", "-b", "feature/a", wt1, "origin/main");
    writeFileSync(path.join(wt1, "a.txt"), "live edit\n");
    const p1 = normalizePathNative(real(wt1));
    let calls = 0;
    const resolveBusy = async () => {
      calls++;
      // Released when the plan is made; held by the time the discard would run.
      return calls === 1
        ? { busyPaths: new Set(), heldPaths: new Set(), releasedPaths: new Set([p1]), threadsChecked: true, pathReasons: new Map(), t3Reachable: true }
        : { busyPaths: new Set([p1]), heldPaths: new Set([p1]), releasedPaths: new Set(), threadsChecked: true, pathReasons: new Map(), t3Reachable: true };
    };
    await withHome(async () => {
      await assert.rejects(
        runWorktreeCommand({ botId: "grok", worktreeTag: "grok", repoPath: work, branch: "feature/next" }, { resolveBusy }),
        (e) => e.code === "worktree-held",
      );
    });
    assert.equal(readFileSync(path.join(wt1, "a.txt"), "utf8"), "live edit\n");
    assert.equal(git(wt1, "branch", "--show-current"), "feature/a");
  });

  it("a detached worktree's commits are saved before anything is reverted, under a branch name git accepts", () => {
    const WT = "/Users/me/my dev/my repo~1-wt-CoreBot-1";
    const plan = planBotWorktree({
      repoPath: "/Users/me/my dev/my repo~1",
      worktreeTag: "CoreBot",
      branch: "feature/next",
      worktreeLines: [{ path: WT, detached: true }],
      porcelain: { [WT]: " M a.txt\n" },
      mergedBranches: { [WT]: [] },
      unpushedLog: { [WT]: "abc unmerged\n" },
      defaultBranch: "main",
      busyPaths: new Set(),
      releasedPaths: new Set([WT]),
    });
    assert.deepEqual(plan.steps.map((st) => st.cmd), ["save-detached", "discard", "switch"]);
    const name = `${plan.steps[0].prefix}abcdef12`;
    assert.equal(name, "saved/my-repo-1-wt-CoreBot-1-abcdef12");
    execFileSync("git", ["check-ref-format", "--branch", name]);
  });

  it("a squash-merged worktree with leftovers says so, and no commits are reported as unmerged", () => {
    const WT = "/Users/me/dev/myrepo-wt-CoreBot-1";
    const verdict = evaluateWorktreeReuse({
      candidate: { path: WT, branch: "refs/heads/feature/x" },
      porcelain: { [WT]: "?? stray.txt\n" },
      mergedBranches: { [WT]: [] },
      squashMerged: { [WT]: { via: "pull-request", pr: { number: 9, url: "u" } } },
      unpushedLog: { [WT]: "abc squashed\n" },
      defaultBranch: "main",
      busyPaths: new Set(),
      releasedPaths: new Set([WT]),
    });
    assert.equal(verdict.reusable, true);
    assert.deepEqual(verdict.discard, { dirty: true, unmergedCommits: false });
    assert.deepEqual(verdict.squashMerged, { via: "pull-request", pr: { number: 9, url: "u" } });
  });

  it("offline, a PR head this clone lacks is not fetched", () => {
    const { work } = repo();
    const head = git(work, "rev-parse", "HEAD");
    const ran = [];
    const spawnSync = (cmd, args, opts) => {
      ran.push(args.join(" "));
      return execFileSyncResult(cmd, args, opts);
    };
    const prs = [{ number: 3, headRefOid: "f".repeat(40), url: "u" }];
    assert.equal(findMergedPullRequestAtHead("main", head, work, { offline: true, spawnSync, listMergedPullRequests: () => prs }), null);
    assert.ok(!ran.some((a) => a.startsWith("fetch")));
  });

  it("two requests for the same free worktree: only the first to claim it goes on (real git)", async () => {
    const { root, work } = repo();
    const wt1 = path.join(root, "work-wt-grok-1");
    git(work, "worktree", "add", "-q", "--detach", wt1, "origin/main");
    await withHome(async () => {
      // Another request claimed it between this one's plan and its git steps.
      const tryClaimWorktree = () => false;
      await assert.rejects(
        runWorktreeCommand({ botId: "grok", worktreeTag: "grok", repoPath: work, branch: "feature/next" }, { tryClaimWorktree }),
        (e) => e.code === "worktree-held",
      );
      assert.equal(git(wt1, "branch", "--show-current"), "");
      // A claim it got is dropped again when git fails.
      const dropped = [];
      await assert.rejects(
        runWorktreeCommand(
          { botId: "grok", worktreeTag: "grok", repoPath: work, branch: "feature/later" },
          { consumeWorktreeClaim: (_b, p) => dropped.push(p), spawnSync: failingSwitch },
        ),
      );
      assert.equal(dropped.length, 1);
    });
  });

  it("a worktree with an unfinished rebase or merge is not reused (real git)", async () => {
    const { root, work } = repo();
    const wt1 = path.join(root, "work-wt-grok-1");
    git(work, "worktree", "add", "-q", "-b", "feature/a", wt1, "origin/main");
    commit(wt1, "a.txt", "ours\n", "ours");
    git(work, "switch", "-qc", "other", "origin/main");
    commit(work, "a.txt", "theirs\n", "theirs");
    assert.throws(() => git(wt1, "merge", "other"));
    const p1 = normalizePathNative(real(wt1));
    const resolveBusy = async () => ({ busyPaths: new Set(), heldPaths: new Set(), releasedPaths: new Set([p1]), threadsChecked: true, pathReasons: new Map(), t3Reachable: true });
    await withHome(async () => {
      const out = await runWorktreeCommand({ botId: "grok", worktreeTag: "grok", repoPath: work, explainOnly: true }, { resolveBusy });
      assert.equal(out.worktrees[0].reusable, false);
      assert.match(out.worktrees[0].reason, /a merge is unfinished/);
    });
  });

  it("a merged PR into another branch than the default one doesn't count", () => {
    const { work } = repo();
    const head = git(work, "rev-parse", "HEAD");
    const prs = [{ number: 4, headRefOid: head, baseRefName: "release", url: "u" }];
    assert.equal(findMergedPullRequestAtHead("feature/x", head, work, { listMergedPullRequests: () => prs }, "main"), null);
    assert.deepEqual(
      findMergedPullRequestAtHead("feature/x", head, work, { listMergedPullRequests: () => [{ ...prs[0], baseRefName: "main" }] }, "main"),
      { number: 4, url: "u" },
    );
  });

  it("for sync and merge, a subagent whose root T3 no longer lists still holds its checkout", async () => {
    const shell = {
      threads: [{ id: "th_1", status: "idle", worktreePath: "/Users/me/dev/repo-wt-grok-1", settledAt: null, lineage: { relationshipToParent: "subagent", rootThreadId: "th_gone" } }],
      archivedThreads: [],
    };
    const { holders } = await worktreeHolders("tok", "/Users/me/dev/repo-wt-grok-1", { shell });
    assert.deepEqual(holders.map((h) => h.threadId), ["th_1"]);
  });

  it("offline, gh is still asked for a PR merged at exactly the local HEAD", () => {
    const { work } = repo();
    const head = git(work, "rev-parse", "HEAD");
    const prs = [{ number: 5, headRefOid: head, baseRefName: "main", url: "u" }];
    assert.deepEqual(findMergedPullRequestAtHead("feature/x", head, work, { offline: true, listMergedPullRequests: () => prs }, "main"), { number: 5, url: "u" });
  });

  it("a create claims its new path, so a second request for the same index is refused (real git)", async () => {
    const { work } = repo();
    await withHome(async () => {
      await assert.rejects(
        runWorktreeCommand({ botId: "grok", worktreeTag: "grok", repoPath: work, branch: "feature/next" }, { tryClaimWorktree: () => false }),
        (e) => e.code === "worktree-held",
      );
      const out = await runWorktreeCommand({ botId: "grok", worktreeTag: "grok", repoPath: work, branch: "feature/next" }, {});
      assert.equal(out.action, "create");
    });
  });

  it("are not reused without the release: the strict rule still applies", async () => {
    const { root, work } = repo();
    const wt1 = path.join(root, "work-wt-grok-1");
    git(work, "worktree", "add", "-q", "-b", "feature/a", wt1, "origin/main");
    writeFileSync(path.join(wt1, "a.txt"), "changed\n");
    await withHome(async () => {
      const out = await runWorktreeCommand({ botId: "grok", worktreeTag: "grok", repoPath: work, branch: "feature/next" }, {});
      assert.equal(out.action, "create");
      assert.match(out.path, /work-wt-grok-2$/);
      assert.equal(git(wt1, "status", "--porcelain"), "M a.txt");
    });
  });

  it("are taken only after a clean, merged worktree", () => {
    const WT1 = "/Users/me/dev/myrepo-wt-CoreBot-1";
    const WT2 = "/Users/me/dev/myrepo-wt-CoreBot-2";
    const plan = planBotWorktree({
      repoPath: "/Users/me/dev/myrepo",
      worktreeTag: "CoreBot",
      branch: "feature/next",
      worktreeLines: [
        { path: WT1, branch: "refs/heads/feature/old" },
        { path: WT2, branch: "refs/heads/feature/done" },
      ],
      porcelain: { [WT1]: " M a.txt\n", [WT2]: "" },
      mergedBranches: { [WT1]: ["main"], [WT2]: ["feature/done", "main"] },
      unpushedLog: { [WT1]: "abc unmerged\n", [WT2]: "" },
      defaultBranch: "main",
      busyPaths: new Set(),
      releasedPaths: new Set([WT1, WT2]),
    });
    assert.equal(plan.path, WT2);
    assert.equal(plan.discard, undefined);
    assert.ok(!plan.steps.some((st) => st.cmd === "discard"));

    const [only] = explainBotWorktrees({
      repoPath: "/Users/me/dev/myrepo",
      worktreeTag: "CoreBot",
      worktreeLines: [{ path: WT1, branch: "refs/heads/feature/old" }],
      porcelain: { [WT1]: " M a.txt\n" },
      mergedBranches: { [WT1]: ["main"] },
      unpushedLog: { [WT1]: "" },
      defaultBranch: "main",
      busyPaths: new Set([WT1]),
      releasedPaths: new Set([WT1]),
      pathReasons: new Map([[WT1, "active 30-minute worktree claim"]]),
    });
    // A busy worktree is never taken, released or not.
    assert.equal(only.reusable, false);
  });

  it("releasedPaths has the worktrees some thread pointed at and all of them let go of", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-busy-"));
    const { releasedPaths, busyPaths } = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      dir,
      claimsFile: path.join(dir, "grok.worktree-claims.json"),
      shell: {
        threads: [
          { id: "th_1", status: "completed", worktreePath: "/Users/me/dev/repo-wt-grok-1", settledAt: "2026-10-01T00:00:00Z" },
          { id: "th_2", status: "idle", worktreePath: "/Users/me/dev/repo-wt-grok-1", settledOverride: "settled" },
          { id: "th_3", status: "completed", worktreePath: "/Users/me/dev/repo-wt-grok-2", settledAt: "2026-10-01T00:00:00Z" },
          { id: "th_4", status: "completed", worktreePath: "/Users/me/dev/repo-wt-grok-2", settledAt: null },
        ],
        archivedThreads: [
          { id: "th_5", status: "completed", worktreePath: "/Users/me/dev/repo-wt-grok-3", archivedAt: "2026-10-01T00:00:00Z" },
          { id: "th_6", status: "completed", worktreePath: "/Users/me/dev/repo-wt-grok-4", archivedAt: "2026-10-01T00:00:00Z" },
        ],
        // A project's own folder: threads may run there with no worktree of their own.
        projects: [{ id: "proj_1", workspaceRoot: "/Users/me/dev/repo-wt-grok-4" }],
      },
    });
    // A subagent whose root T3 no longer lists: free, but not released.
    const orphan = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      dir,
      claimsFile: path.join(dir, "grok.worktree-claims.json"),
      shell: {
        threads: [{ id: "th_7", status: "idle", worktreePath: "/Users/me/dev/repo-wt-grok-5", settledAt: null, lineage: { relationshipToParent: "subagent", rootThreadId: "th_gone" } }],
        archivedThreads: [],
      },
    });
    assert.equal(orphan.busyPaths.size, 0);
    assert.equal(orphan.releasedPaths.size, 0);

    // Another bot's Claude Code session was launched in a worktree a settled T3 thread points at.
    const dir2 = mkdtempSync(path.join(tmpdir(), "gd-busy-"));
    upsertThread({ bot: "KitBot", threadId: "cc_1", backend: "claude", worktreePath: "/Users/me/dev/repo-wt-grok-6", createdAt: "2026-10-01T00:00:00.000Z" }, { dir: dir2 });
    const cross = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      dir: dir2,
      claimsFile: path.join(dir2, "grok.worktree-claims.json"),
      shell: { threads: [{ id: "th_8", status: "completed", worktreePath: "/Users/me/dev/repo-wt-grok-6", settledAt: "2026-10-01T00:00:00Z" }], archivedThreads: [] },
    });
    assert.equal(cross.releasedPaths.size, 0);

    // Settled, then asked to run again: its settled mark may be stale, so it isn't released.
    const rerun = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      dir,
      claimsFile: path.join(dir, "grok.worktree-claims.json"),
      shell: {
        threads: [{ id: "th_9", status: "idle", worktreePath: "/Users/me/dev/repo-wt-grok-7", settledAt: "2026-10-01T00:00:00Z", latestRunRequestedAt: "2026-10-02T00:00:00Z" }],
        archivedThreads: [],
      },
    });
    assert.equal(rerun.releasedPaths.size, 0);
    assert.equal(rerun.busyPaths.size, 0);
    assert.deepEqual([...releasedPaths].sort(), ["/Users/me/dev/repo-wt-grok-1", "/Users/me/dev/repo-wt-grok-3"].map(normalizePathNative));
    assert.deepEqual([...busyPaths], [normalizePathNative("/Users/me/dev/repo-wt-grok-2")]);
  });
});
