import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isThreadBlockingWorktreeReuse,
  resolveBusyWorktreePaths,
} from "../lib/worktree-busy.js";

function writeThreadLog(file, threads) {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ threads }, null, 2));
}

describe("worktree busy resolution", () => {
  it("treats idle shell thread as not busy", () => {
    const verdict = isThreadBlockingWorktreeReuse({
      shellThread: { id: "th_1", status: "idle" },
      detail: { projection: { runs: [], runtimeRequests: [], messages: [] } },
    });
    assert.equal(verdict.busy, false);
  });

  it("treats active run as busy", () => {
    const verdict = isThreadBlockingWorktreeReuse({
      shellThread: { id: "th_1", status: "active" },
      detail: {
        projection: {
          runs: [{ id: "run-1", status: "running", providerThreadId: "pt-1" }],
          runtimeRequests: [],
          messages: [],
        },
      },
    });
    assert.equal(verdict.busy, true);
  });

  it("does not mark worktree busy for settled logged thread (mixed slashes)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3bot-busy-"));
    const logFile = join(dir, "appbot.threads.json");
    writeThreadLog(logFile, [
      {
        threadId: "th_old",
        worktreePath: "D:/Projects/sample-app-wt-appbot-1",
        projectId: "p1",
        instanceId: "i",
        model: "m",
        title: "t",
        createdAt: "2020-01-01T00:00:00.000Z",
      },
    ]);

    const { busyPaths, t3Reachable } = await resolveBusyWorktreePaths("appbot", {
      token: "tok",
      threadLogFile: logFile,
      claimsFile: join(dir, "appbot.worktree-claims.json"),
      getShellSnapshot: async () => ({
        threads: [{ id: "th_old", status: "settled" }],
      }),
      getThreadSnapshot: async () => {
        throw new Error("should not fetch settled thread");
      },
    });
    assert.equal(t3Reachable, true);
    assert.equal(busyPaths.size, 0);
  });

  it("marks worktree busy when thread is running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3bot-busy-"));
    const logFile = join(dir, "grok.threads.json");
    writeThreadLog(logFile, [
      {
        threadId: "th_live",
        worktreePath: "C:\\dev\\myrepo-wt-grok-1",
        projectId: "p1",
        instanceId: "i",
        model: "m",
        title: "t",
        createdAt: "2020-01-01T00:00:00.000Z",
      },
    ]);

    const { busyPaths } = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      threadLogFile: logFile,
      claimsFile: join(dir, "grok.worktree-claims.json"),
      getShellSnapshot: async () => ({
        threads: [{ id: "th_live", status: "active" }],
      }),
      getThreadSnapshot: async () => ({
        projection: {
          runs: [{ id: "run-1", status: "running", providerThreadId: "pt-1" }],
          runtimeRequests: [],
          messages: [],
        },
      }),
    });
    assert.equal(busyPaths.size, 1);
    assert.ok(busyPaths.has("C:\\dev\\myrepo-wt-grok-1"));
  });

  it("keeps worktree busy when T3 shell is unreachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3bot-busy-"));
    const logFile = join(dir, "grok.threads.json");
    writeThreadLog(logFile, [
      {
        threadId: "th_live",
        worktreePath: "C:\\dev\\myrepo-wt-grok-1",
        projectId: "p1",
        instanceId: "i",
        model: "m",
        title: "t",
        createdAt: "2020-01-01T00:00:00.000Z",
      },
    ]);

    const { busyPaths, t3Reachable, warning } = await resolveBusyWorktreePaths("grok", {
      token: "tok",
      threadLogFile: logFile,
      claimsFile: join(dir, "grok.worktree-claims.json"),
      getShellSnapshot: async () => {
        throw new Error("network down");
      },
    });
    assert.equal(t3Reachable, false);
    assert.match(warning, /unreachable|network/i);
    assert.equal(busyPaths.size, 1);
  });
});
