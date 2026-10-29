import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addWorktreeClaim,
  consumeWorktreeClaim,
  claimedWorktreePaths,
  pruneExpiredClaims,
  WORKTREE_CLAIM_TTL_MS,
} from "../lib/state/worktree-claims.js";
import { planBotWorktree } from "../lib/worktree/plan.js";

describe("worktree claims", () => {
  it("reserves path until consumed or expired", () => {
    const dir = mkdtempSync(join(tmpdir(), "gd-claims-"));
    const claimsFile = join(dir, "bot.worktree-claims.json");
    const deps = { claimsFile };
    const now = Date.now();

    addWorktreeClaim("bot", { path: "C:\\dev\\repo-wt-grok-1", branch: "feature/a" }, now, deps);
    assert.ok(claimedWorktreePaths("bot", now, deps).has("C:\\dev\\repo-wt-grok-1"));

    consumeWorktreeClaim("bot", "C:\\dev\\repo-wt-grok-1", now, deps);
    assert.equal(claimedWorktreePaths("bot", now, deps).size, 0);
  });

  it("drops expired claims", () => {
    const old = new Date(Date.now() - WORKTREE_CLAIM_TTL_MS - 1000).toISOString();
    const pruned = pruneExpiredClaims([
      { path: "/wt/1", branch: "b", claimedAt: old },
      { path: "/wt/2", branch: "b", claimedAt: new Date().toISOString() },
    ]);
    assert.equal(pruned.length, 1);
    assert.equal(pruned[0].path, "/wt/2");
  });

  it("second worktree plan skips claimed path", () => {
    const wt1 = "C:\\dev\\myrepo-wt-grok-1";
    const wt2 = "C:\\dev\\myrepo-wt-grok-2";
    const plan = planBotWorktree({
      repoPath: "C:\\dev\\myrepo",
      worktreeTag: "grok",
      branch: "feature/second",
      worktreeLines: [
        { path: wt1, branch: "refs/heads/feature/old" },
        { path: wt2, branch: "refs/heads/feature/old2" },
      ],
      porcelain: { [wt1]: "", [wt2]: "" },
      mergedBranches: {
        [wt1]: ["feature/old", "main"],
        [wt2]: ["feature/old2", "main"],
      },
      unpushedLog: { [wt1]: "", [wt2]: "" },
      defaultBranch: "main",
      busyPaths: new Set([wt1]),
    });
    assert.equal(plan.action, "reuse");
    assert.equal(plan.path, wt2);
  });
});
