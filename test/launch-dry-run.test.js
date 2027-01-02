import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cliEnv, runCli } from "./cli-env.js";
import { BOT_ID, CLAUDE_TOGGLE_CACHE, CODEX_FAST_CACHE, OTHER_THREAD_ID, PROJECT_UUID, THREAD_ID } from "./fixtures.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { setBotName } from "../lib/state/bots.js";
import { claimKey, finishKey } from "../lib/state/command-keys.js";
import { findProject } from "../lib/projects-match.js";
import { resolveProject } from "../lib/backend/t3/client.js";
import { checkSettleBlockers } from "../lib/backend/t3/settle-orphaned.js";
import { launchThread } from "../lib/backend/codex/session-ops.js";
import { buildLaunchKeySpec } from "../lib/cli/launch/check.js";
import { run as next } from "../lib/cli/commands/next.js";
import { splitCommandLine } from "../lib/cli/commands/batch.js";

/** A batch line as argv (the words of a launch line, quotes taken off). */
const splitArgs = (line) => splitCommandLine(line);

const TOKEN = `${"a".repeat(20)}.${"b".repeat(20)}`;
const antigravityCache = JSON.parse(readFileSync(new URL("./fixtures/t3-caches/antigravity.json", import.meta.url), "utf8"));

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

const cli = (args, env, input) => runCli(args, { env, input });

/**
 * Isolated test harness: a real git repo with bare origin + one existing worktree on `feature/existing`,
 * a fake T3 HTTP server (no WebSocket launch endpoint: any real launch attempt would fail), and
 * `~/.t3/userdata/model-manifest.json` + `~/.t3/caches/` with Antigravity + a no-effort provider.
 */
async function setupHarness({ threads = [], defaultRuntimeMode = "full-access" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "gd-dryrun-"));
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "myapp");
  const wt = path.join(root, "myapp-wt-existing");
  git(root, "init", "--bare", "-q", "-b", "main", origin);
  git(root, "clone", "-q", origin, repo);
  for (const [k, v] of [["user.name", "Alex"], ["user.email", "alex@example.com"], ["commit.gpgsign", "false"]]) {
    git(repo, "config", k, v);
  }
  writeFileSync(path.join(repo, "README.md"), "# myapp\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  git(repo, "worktree", "add", "-q", "-b", "feature/existing", wt, "origin/main");

  const seen = [];
  const shell = {
    projects: [{ id: PROJECT_UUID, title: "myapp", workspaceRoot: repo }],
    threads,
    archivedThreads: [],
  };
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/orchestration/shell") return res.end(JSON.stringify(shell));
    res.statusCode = 404;
    res.end(JSON.stringify({ message: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const home = path.join(root, "home");
  const t3Userdata = path.join(home, ".t3", "userdata");
  const t3Caches = path.join(home, ".t3", "caches");
  const dataDir = path.join(home, ".grokbot-dispatcher");
  for (const d of [t3Userdata, t3Caches, dataDir]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(t3Userdata, "server-runtime.json"), JSON.stringify({ port: server.address().port }));
  writeFileSync(path.join(t3Userdata, "settings.json"), JSON.stringify({ defaultRuntimeMode }));
  writeFileSync(path.join(t3Userdata, "model-manifest.json"), JSON.stringify({ manifest: { providers: {} } }));
  writeFileSync(path.join(t3Caches, "antigravity.json"), JSON.stringify(antigravityCache));
  writeFileSync(
    path.join(t3Caches, "noeffort.json"),
    JSON.stringify({
      instanceId: "noeffort",
      driver: "noeffort",
      models: [
        { slug: "plain-1", capabilities: { optionDescriptors: [{ id: "fastMode", type: "boolean" }] } },
        { slug: "empty-1", capabilities: { optionDescriptors: [] } },
      ],
    }),
  );
  writeFileSync(path.join(dataDir, "t3-shared.token"), `${TOKEN}\n`);

  const env = cliEnv(home);
  const cleanup = () => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, wt, home, dataDir, env, seen, shell, cleanup };
}

describe("launch --dry-run and multi-problem validation", () => {
  it("checks batch defaults and per-step off switches against the chosen account", async () => {
    const h = await setupHarness();
    try {
      writeFileSync(path.join(h.home, ".t3", "caches", "claudeAgent.json"), JSON.stringify(CLAUDE_TOGGLE_CACHE));
      const line = "launch --project myapp --instance claudeAgent --model both --title Fix --prompt Go";
      const out = await cli(["batch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot", "--fast", "--no-ultracode"], h.env,
        [line, line + " --no-fast --ultracode", line.replace("both", "ultra-only"),
          "send --thread th_1 --prompt Go --fold", "model --thread th_1 --model both --no-fast"].join("\n"));
      const [first, second, bad, fold, model] = out.json.steps.map((s) => s.result);
      assert.deepEqual(first.modelSelection.options, [{ id: "fastMode", value: true }, { id: "ultracode", value: false }]);
      assert.deepEqual(second.modelSelection.options, [{ id: "fastMode", value: false }, { id: "ultracode", value: true }]);
      assert.equal(second.fast, false);
      assert.equal(second.ultracode, true);
      assert.equal(bad.problems[0].check, "fast");
      assert.match(fold.error, /--fold/);
      assert.equal(model.fast, false);
      assert.equal(model.executed, false);
    } finally {
      h.cleanup();
    }
  });

  it("shows Fast and its catalog id only when requested", async () => {
    const h = await setupHarness();
    try {
      writeFileSync(path.join(h.home, ".t3", "caches", "codex.json"), JSON.stringify(CODEX_FAST_CACHE));
      const args = ["launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot", "--project", "myapp", "--instance", "codex", "--model", "m1", "--effort", "high", "--title", "Fix", "--prompt", "Go"];
      const standard = await cli(args, h.env);
      assert.equal(standard.code, 0, standard.stdout + standard.stderr);
      assert.equal(Object.hasOwn(standard.json, "fast"), false);
      assert.deepEqual(standard.json.modelSelection.options, [{ id: "reasoningEffort", value: "high" }]);

      const fast = await cli([...args, "--fast"], h.env);
      assert.equal(fast.code, 0, fast.stdout + fast.stderr);
      assert.equal(fast.json.fast, true);
      assert.deepEqual(fast.json.modelSelection.options, [...standard.json.modelSelection.options, { id: "serviceTier", value: "priority" }]);
    } finally {
      h.cleanup();
    }
  });
  it("--skip-lfs with --worktree-path: that worktree is used as it is (a warning when it has its LFS content); without --worktree still refused", async () => {
    const h = await setupHarness();
    try {
      const baseArgs = [
        "launch", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Fix bug", "--prompt", "Investigate.",
        "--worktree", "--worktree-path", h.wt, "--branch", "feature/existing", "--skip-lfs",
      ];
      const dry = await cli([...baseArgs, "--dry-run"], h.env);
      assert.equal(dry.code, 0, dry.stdout + dry.stderr);
      assert.equal(dry.json.ok, true);
      assert.equal(dry.json.worktree.action, "use-existing");
      assert.equal(dry.json.skipLfs, undefined, "made with its LFS content: not a skip-LFS worktree");
      assert.ok(dry.json.warnings.some((w) => w.includes("--skip-lfs changed nothing") && w.includes(h.wt)));
      assert.equal(existsSync(path.join(h.dataDir, "bots.json")), false, "dry-run writes no bots.json");

      // One grokbot-dispatcher made without LFS content: --skip-lfs says so, with no warning.
      writeFileSync(
        path.join(h.dataDir, `${BOT_ID}.worktrees.json`),
        JSON.stringify({ worktrees: { [h.wt]: { skipLfs: true, updatedAt: "2026-10-01T00:00:00Z" } } }),
      );
      const recorded = await cli([...baseArgs, "--dry-run"], h.env);
      assert.equal(recorded.code, 0, recorded.stdout + recorded.stderr);
      assert.equal(recorded.json.skipLfs, true);
      assert.equal(recorded.json.worktree.skipLfs, true);
      assert.ok(!(recorded.json.warnings ?? []).some((w) => /--skip-lfs changed nothing/.test(w)));

      const noWorktree = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot", "--project", "myapp", "--instance", "antigravity",
        "--model", "claude-opus-5-5", "--title", "Fix", "--prompt", "Go", "--local", "--skip-lfs",
      ], h.env);
      assert.equal(noWorktree.code, 1);
      assert.ok(noWorktree.json.problems.some((p) => /--skip-lfs needs --worktree/.test(p.error)));
    } finally {
      h.cleanup();
    }
  });

  it("regression 2: catches --worktree-path without --branch and names the checked-out branch in the fix", async () => {
    const h = await setupHarness();
    try {
      const baseArgs = [
        "launch", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Fix bug", "--prompt", "Investigate.",
        "--worktree", "--worktree-path", h.wt,
      ];
      const dry = await cli([...baseArgs, "--dry-run"], h.env);
      assert.equal(dry.code, 1);
      assert.equal(dry.json.ok, false);
      assert.equal(dry.json.dryRun, true);
      assert.equal(dry.json.problems.length, 1);
      assert.match(dry.json.problems[0].error, /--worktree-path needs --branch/);
      assert.match(dry.json.problems[0].fix, /--branch feature\/existing/);

      const real = await cli(baseArgs, h.env);
      assert.equal(real.code, 1);
      assert.match(real.json.error, /--worktree-path needs --branch/);
    } finally {
      h.cleanup();
    }
  });

  it("regression 3: catches an option a model doesn't support (invalid effort value, model with no effort, empty optionDescriptors, unknown option)", async () => {
    const h = await setupHarness();
    try {
      // Unsupported effort value (`xhigh` on Antigravity claude-opus-5-5, which only offers low/medium/high)
      const badEffortVal = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5", "--effort", "xhigh",
        "--title", "Fix", "--prompt", "Go", "--worktree", "--repo-path", h.repo, "--branch", "feat/effort",
      ], h.env);
      assert.equal(badEffortVal.code, 1);
      assert.equal(badEffortVal.json.ok, false);
      assert.equal(badEffortVal.json.problems[0].check, "effort");
      assert.match(badEffortVal.json.problems[0].error, /Invalid effort "xhigh" for claude-opus-5-5; allowed: low, medium, high/);
      assert.match(badEffortVal.json.problems[0].fix, /low \| medium \| high/);

      // Model with no reasoning option in optionDescriptors
      const noEffort = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "noeffort", "--model", "plain-1", "--effort", "high",
        "--title", "Fix", "--prompt", "Go", "--worktree", "--repo-path", h.repo, "--branch", "feat/no-effort",
      ], h.env);
      assert.equal(noEffort.code, 1);
      assert.equal(noEffort.json.problems[0].check, "effort");
      assert.match(noEffort.json.problems[0].error, /does not support --effort/);
      assert.match(noEffort.json.problems[0].fix, /Drop --effort/);

      // Model with explicit empty optionDescriptors: []
      const emptyOpts = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "noeffort", "--model", "empty-1", "--effort", "low",
        "--title", "Fix", "--prompt", "Go", "--worktree", "--repo-path", h.repo, "--branch", "feat/empty",
      ], h.env);
      assert.equal(emptyOpts.code, 1);
      assert.equal(emptyOpts.json.problems[0].check, "effort");
      assert.match(emptyOpts.json.problems[0].error, /does not support --effort/);

      // Unknown option like --thinking
      const unknownOpt = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5", "--thinking", "high",
        "--title", "Fix", "--prompt", "Go", "--local",
      ], h.env);
      assert.equal(unknownOpt.code, 1);
      assert.equal(unknownOpt.json.problems[0].check, "flags");
      assert.match(unknownOpt.json.problems[0].error, /Unknown launch option "--thinking"/);
      assert.match(unknownOpt.json.problems[0].fix, /--effort/);
    } finally {
      h.cleanup();
    }
  });

  it("reports all three flag/model problems (and project lookup in dry-run) at once in one call", async () => {
    const h = await setupHarness();
    try {
      const badArgs = [
        "launch", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "no-such-project", "--instance", "antigravity", "--model", "claude-opus-5-5", "--effort", "xhigh",
        "--title", "Fix all", "--prompt", "Go",
        "--worktree", "--worktree-path", h.wt, "--base", "origin/main",
      ];

      // Real launch reports all flag + model problems together without contacting T3 or touching git
      const real = await cli(badArgs, h.env);
      assert.equal(real.code, 1);
      assert.equal(real.json.ok, false);
      assert.equal(real.json.code, "launch-invalid");
      assert.equal(real.json.problems.length, 3);
      assert.ok(real.json.problems.some((p) => /--worktree-path needs --branch/.test(p.error) && /feature\/existing/.test(p.fix)));
      assert.ok(real.json.problems.some((p) => /--base can't be used with --worktree-path/.test(p.error) && /Drop --base/.test(p.fix)));
      assert.ok(real.json.problems.some((p) => /Invalid effort "xhigh"/.test(p.error) && /low \| medium \| high/.test(p.fix)));
      assert.equal(h.seen.length, 0, "real launch failed locally before contacting T3");

      // Dry-run ALSO checks project against T3 and reports all 4 problems at once
      const dry = await cli([...badArgs, "--dry-run"], h.env);
      assert.equal(dry.code, 1);
      assert.equal(dry.json.ok, false);
      assert.equal(dry.json.dryRun, true);
      assert.equal(dry.json.problems.length, 4);
      assert.ok(dry.json.problems.some((p) => p.check === "project" && /Project not found/.test(p.error) && /myapp/.test(p.fix)));
      assert.equal(git(h.repo, "worktree", "list").trim().split("\n").length, 2, "no worktree created");
    } finally {
      h.cleanup();
    }
  });

  it("without --runtime a launch from a T3 thread runs in that thread's mode, fitted to the provider; else T3's default", async () => {
    const lead = (runtimeMode) => ({ id: THREAD_ID, title: "Lead", projectId: PROJECT_UUID, status: "running", worktreePath: null, runtimeMode });
    const args = [
      "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
      "--project", "myapp", "--instance", "antigravity", "--model", "gemini-4-neon",
      "--title", "Worker", "--prompt", "Do the part.",
    ];
    for (const [parentMode, want, warned] of [["full-access", "full-access", false], ["auto", "auto-accept-edits", true], ["approval-required", "approval-required", false]]) {
      // T3's own default says approval-required: the launching thread's mode still wins.
      const h = await setupHarness({ threads: [lead(parentMode)], defaultRuntimeMode: "approval-required" });
      try {
        const out = await cli(args, { ...h.env, T3CODE_THREAD_ID: THREAD_ID });
        assert.equal(out.code, 0, out.stdout + out.stderr);
        assert.deepEqual([out.json.runtimeMode, out.json.runtimeFrom], [want, "parent"], parentMode);
        assert.equal((out.json.warnings ?? []).some((w) => /does not offer runtime "auto"/.test(w)), warned, parentMode);
        // A thread T3 doesn't list, and no thread at all: T3's default.
        for (const env of [{ ...h.env, T3CODE_THREAD_ID: OTHER_THREAD_ID }, h.env]) {
          const plain = await cli(args, env);
          assert.deepEqual([plain.json.runtimeMode, plain.json.runtimeFrom], ["approval-required", "t3-settings"]);
        }
        // --runtime wins over the launching thread.
        const flagged = await cli([...args, "--runtime", "approval-required"], { ...h.env, T3CODE_THREAD_ID: THREAD_ID });
        assert.deepEqual([flagged.json.runtimeMode, flagged.json.runtimeFrom], ["approval-required", "flag"]);
      } finally {
        h.cleanup();
      }
    }
  });

  it("clean launch --dry-run returns what it would do without creating a thread, worktree, branch, or state files", async () => {
    const h = await setupHarness();
    try {
      const wtBefore = git(h.repo, "worktree", "list");
      const branchesBefore = git(h.repo, "branch", "--list");

      // 1. --worktree --repo-path --branch (would create new worktree + branch)
      const createDry = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "gemini-4-neon", "--effort", "xhigh",
        "--title", "Build feature", "--prompt", "Implement it.",
        "--worktree", "--repo-path", h.repo, "--branch", "feature/dry-new", "--skip-lfs", "--group", "ship", "--keep-open",
      ], h.env);
      assert.equal(createDry.code, 0, createDry.stdout + createDry.stderr);
      assert.equal(createDry.json.ok, true);
      assert.equal(createDry.json.dryRun, true);
      assert.equal(createDry.json.backend, "t3");
      assert.equal(createDry.json.title, "CoreBot · Build feature");
      assert.equal(createDry.json.projectId, PROJECT_UUID);
      assert.equal(createDry.json.instance, "antigravity");
      assert.equal(createDry.json.instanceFrom, "flag");
      assert.equal(createDry.json.model, "gemini-4-neon");
      assert.deepEqual(createDry.json.modelSelection.options, [{ id: "thought_level", value: "xhigh" }]);
      assert.equal(createDry.json.runtimeMode, "full-access");
      assert.equal(createDry.json.runtimeFrom, "t3-settings");
      assert.equal(createDry.json.worktree.action, "create");
      assert.equal(createDry.json.worktree.reused, false);
      assert.equal(createDry.json.worktree.branch, "feature/dry-new");
      assert.equal(createDry.json.worktree.skipLfs, true);
      assert.equal(createDry.json.workspaceStrategy.type, "existing_worktree");
      assert.equal(createDry.json.group, "ship");
      assert.equal(createDry.json.keepOpen, true);
      assert.deepEqual(
        createDry.json.pauseThresholds,
        { session: 10, weekly: 2, from: { session: "default", weekly: "default" } },
        "the thresholds it would run with: 10% on the 5-hour window, 2% on the weekly one",
      );
      assert.equal("pauseAt" in createDry.json, false, "no thread threshold given");

      // Verify NOTHING was created or mutated
      assert.equal(git(h.repo, "worktree", "list"), wtBefore, "no worktree created");
      assert.equal(git(h.repo, "branch", "--list"), branchesBefore, "no branch created");
      assert.equal(existsSync(createDry.json.worktree.path), false, "planned worktree folder does not exist");
      assert.equal(existsSync(path.join(h.dataDir, "bots.json")), false, "bots.json untouched");
      assert.equal(existsSync(path.join(h.dataDir, "threads.active.json")), false, "thread store untouched");
      assert.equal(existsSync(path.join(h.dataDir, "command-keys.json")), false, "command keys untouched");
      assert.equal(existsSync(path.join(h.dataDir, `${BOT_ID}.worktree-claims.json`)), false, "no worktree claim written");

      // 2. --worktree --worktree-path --branch (clean existing worktree)
      const existingDry = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5", "--effort", "high",
        "--title", "Continue", "--prompt", "Carry on.",
        "--worktree", "--worktree-path", h.wt, "--branch", "feature/existing",
        "--pause-at", "15", "--pause-at-weekly", "off",
      ], h.env);
      assert.equal(existingDry.code, 0, existingDry.stdout);
      assert.equal(existingDry.json.ok, true);
      assert.deepEqual([existingDry.json.pauseAt, existingDry.json.pauseAtWeekly], [15, null]);
      assert.deepEqual(existingDry.json.pauseThresholds, { session: 15, weekly: null, from: { session: "thread", weekly: "thread" } });
      assert.equal(existingDry.json.worktree.action, "use-existing");
      assert.equal(existingDry.json.branch, "feature/existing");

      // --no-pause, or a bare --force: both off, and the output says which turned them off.
      const pauseDry = (extra) =>
        cli([
          "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
          "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
          "--title", "Unpaused", "--prompt", "Run on.", "--local", ...extra,
        ], h.env);
      const off = { session: null, weekly: null, from: { session: "thread", weekly: "thread" } };
      for (const [extra, noPause] of [[["--no-pause"], "flag"], [["--force"], "force"]]) {
        const dry = await pauseDry(extra);
        assert.equal(dry.code, 0, dry.stdout);
        assert.deepEqual([dry.json.pauseAt, dry.json.pauseAtWeekly, dry.json.noPause], [null, null, noPause], extra.join(" "));
        assert.deepEqual(dry.json.pauseThresholds, off);
      }
      const forcedOwn = await pauseDry(["--force", "--pause-at-weekly", "1"]);
      assert.deepEqual([forcedOwn.json.noPause, forcedOwn.json.pauseThresholds.session, forcedOwn.json.pauseThresholds.weekly], [undefined, 10, 1], "a threshold of its own keeps the pause");
      const both = await pauseDry(["--no-pause", "--pause-at", "5"]);
      assert.equal(both.code, 1);
      assert.match(both.json.problems.map((p) => p.error).join("\n"), /--no-pause turns off both pause thresholds/);

      // 3. --local --branch (clean local branch plan without switching or creating branch)
      const localDry = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Local check", "--prompt", "Inspect.",
        "--local", "--branch", "feature/local-dry",
      ], h.env);
      assert.equal(localDry.code, 0, localDry.stdout);
      assert.equal(localDry.json.ok, true);
      assert.equal(localDry.json.workspaceStrategy.type, "root");
      assert.equal(localDry.json.workspaceStrategy.branch, "feature/local-dry");
      assert.equal(git(h.repo, "symbolic-ref", "--short", "HEAD").trim(), "main", "local checkout stayed on main");
      assert.equal(git(h.repo, "branch", "--list", "feature/local-dry").trim(), "", "local branch not created");
    } finally {
      h.cleanup();
    }
  });

  it("launch --dry-run catches branch mismatch, bad base, and checked-out branch conflicts", async () => {
    const h = await setupHarness();
    try {
      // Wrong branch on --worktree-path
      const mismatch = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Check", "--prompt", "Go",
        "--worktree", "--worktree-path", h.wt, "--branch", "feature/other",
      ], h.env);
      assert.equal(mismatch.code, 1);
      assert.equal(mismatch.json.code, "worktree-branch-mismatch");
      assert.equal(mismatch.json.problems[0].check, "branch");
      assert.match(mismatch.json.problems[0].fix, /--branch feature\/existing/);

      // Bad --base
      const badBase = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Check", "--prompt", "Go",
        "--worktree", "--repo-path", h.repo, "--branch", "feature/y", "--base", "origin/no-such-ref",
      ], h.env);
      assert.equal(badBase.code, 1);
      assert.equal(badBase.json.code, "bad-base");
      assert.equal(badBase.json.problems[0].check, "branch");

      // Branch already checked out in non-bot worktree
      const checkedOut = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Check", "--prompt", "Go",
        "--worktree", "--repo-path", h.repo, "--branch", "feature/existing",
      ], h.env);
      assert.equal(checkedOut.code, 1);
      assert.equal(checkedOut.json.code, "worktree-branch-checked-out");
      assert.equal(checkedOut.json.problems[0].check, "branch");
    } finally {
      h.cleanup();
    }
  });
});

describe("next --dry-run", () => {
  it("checks the finished thread and launch flags without settling or launching", async () => {
    const h = await setupHarness({
      threads: [{ id: THREAD_ID, title: "CoreBot · Old", projectId: PROJECT_UUID, status: "idle", worktreePath: null }],
    });
    try {
      setBotName(BOT_ID, "CoreBot", { botsFile: path.join(h.dataDir, "bots.json") });
      upsertThread(
        {
          bot: BOT_ID,
          threadId: THREAD_ID,
          backend: "t3",
          projectId: PROJECT_UUID,
          instanceId: "antigravity",
          model: "claude-opus-5-5",
          worktreePath: h.wt,
          branch: "feature/existing",
          title: "CoreBot · Prev",
          createdAt: "2026-10-01T00:00:00Z",
        },
        { dir: h.dataDir },
      );

      // Clean next --dry-run on same branch
      const clean = await cli([
        "next", "--dry-run", "--bot", BOT_ID, "--thread", THREAD_ID,
        "--title", "Follow-up", "--prompt", "Do the next part.",
      ], h.env);
      assert.equal(clean.code, 0, clean.stdout + clean.stderr);
      assert.equal(clean.json.ok, true);
      assert.equal(clean.json.dryRun, true);
      assert.deepEqual(clean.json.wouldSettle, { threadId: THREAD_ID, when: "after-launch" });
      assert.deepEqual(clean.json.reused, { worktreePath: h.wt, branch: "feature/existing" });
      assert.equal(clean.json.worktree.action, "use-existing");

      // Clean next --dry-run on new branch (wouldSettle before-launch, creates no branch/worktree)
      const newBr = await cli([
        "next", "--dry-run", "--bot", BOT_ID, "--thread", THREAD_ID,
        "--title", "Next branch", "--prompt", "Start fresh.", "--branch", "feature/next-dry",
      ], h.env);
      assert.equal(newBr.code, 0, newBr.stdout + newBr.stderr);
      assert.equal(newBr.json.ok, true);
      assert.deepEqual(newBr.json.wouldSettle, { threadId: THREAD_ID, when: "before-launch" });
      assert.equal(newBr.json.worktree.branch, "feature/next-dry");
      assert.equal(git(h.repo, "branch", "--list", "feature/next-dry").trim(), "", "no branch created");

      // next --dry-run: --skip-lfs with the inherited --worktree-path is no longer refused (that worktree is used as it
      // is, and a warning says --skip-lfs changed nothing); a bad --effort still is
      const bad = await cli([
        "next", "--dry-run", "--bot", BOT_ID, "--thread", THREAD_ID,
        "--title", "Broken", "--prompt", "Try.", "--skip-lfs", "--effort", "xhigh",
      ], h.env);
      assert.equal(bad.code, 1);
      assert.equal(bad.json.ok, false);
      assert.equal(bad.json.dryRun, true);
      assert.deepEqual(bad.json.problems.map((p) => p.check), ["effort"]);
      assert.ok(bad.json.problems.some((p) => /Invalid effort "xhigh"/.test(p.error)));
      assert.ok(bad.json.warnings.some((w) => /--skip-lfs changed nothing/.test(w)));
    } finally {
      h.cleanup();
    }
  });

  it("never calls settle or ensureThreadWorktree in unit-level next --dry-run", async () => {
    const called = [];
    const rec = { bot: BOT_ID, threadId: THREAD_ID, backend: "t3", projectId: PROJECT_UUID, instanceId: "antigravity", model: "claude-opus-5-5", worktreePath: "/Users/me/wt", branch: "feat", state: "active" };
    const out = await next(
      { values: { bot: BOT_ID, thread: THREAD_ID, title: "Next", prompt: "Go", base: "origin/main" }, flags: { "dry-run": true }, lists: {} },
      "next",
      {
        resolveThread: async () => ({ threadId: THREAD_ID }),
        getThread: () => rec,
        selectedBackend: "t3",
        existsSync: () => false,
        ensureThreadWorktree: async () => called.push("recreate"),
        organizeThread: async () => called.push("settle"),
        launch: async (parsed) => {
          called.push(["launch", parsed.flags["dry-run"]]);
          return { ok: false, dryRun: true, error: "bad effort", problems: [{ check: "effort", error: "bad effort", fix: "fix effort" }] };
        },
      },
    );
    assert.deepEqual(called, [["launch", true]], "settle and recreate were never called");
    assert.equal(out.ok, false);
    assert.equal(out.dryRun, true);
    assert.equal(out.problems.length, 2, "combines next's --base problem with launch's --effort problem");
    assert.ok(out.problems.some((p) => /--base needs a new --branch/.test(p.error)));
    assert.ok(out.problems.some((p) => /bad effort/.test(p.error)));
  });
});

describe("batch --dry-run and batch launch --dry-run steps", () => {
  it("batch --dry-run checks every step (never stops early), reports all problems, and executes nothing", async () => {
    const h = await setupHarness();
    try {
      const wtBefore = git(h.repo, "worktree", "list");
      const batchInput = [
        `settle --thread ${OTHER_THREAD_ID}`,
        `launch --project myapp --instance antigravity --model claude-opus-5-5 --effort xhigh --title "Bad" --worktree --worktree-path "${h.wt}" --base origin/main --prompt <<P1`,
        "Bad launch prompt",
        "P1",
        `launch --project myapp --instance antigravity --model gemini-4-neon --effort high --title "Good" --worktree --repo-path "${h.repo}" --branch feat/batch-dry --prompt <<P2`,
        "Good launch prompt",
        "P2",
      ].join("\n");

      const res = await cli(["batch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot"], h.env, batchInput);
      assert.equal(res.code, 1);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.dryRun, true);
      assert.equal(res.json.ran, 3);
      assert.equal(res.json.failed, 1);
      assert.equal(res.json.skipped, 0, "all steps checked even after step 2 failed");

      // Step 1: non-launch command syntax-checked only, not executed
      assert.equal(res.json.steps[0].result.ok, true);
      assert.equal(res.json.steps[0].result.dryRun, true);
      assert.equal(res.json.steps[0].result.executed, false);

      // Step 2: all 3 launch problems reported at once
      const step2 = res.json.steps[1].result;
      assert.equal(step2.ok, false);
      assert.equal(step2.dryRun, true);
      assert.equal(step2.problems.length, 3);
      assert.ok(step2.problems.some((p) => /--base can't be used with --worktree-path/.test(p.error)));
      assert.ok(step2.problems.some((p) => /--worktree-path needs --branch/.test(p.error)));
      assert.ok(step2.problems.some((p) => /Invalid effort "xhigh"/.test(p.error)));

      // Step 3: clean launch dry-run checked after step 2's failure
      const step3 = res.json.steps[2].result;
      assert.equal(step3.ok, true);
      assert.equal(step3.dryRun, true);
      assert.equal(step3.worktree.action, "create");
      assert.equal(step3.worktree.branch, "feat/batch-dry");

      // Nothing created on disk
      assert.equal(git(h.repo, "worktree", "list"), wtBefore);
      assert.equal(git(h.repo, "branch", "--list", "feat/batch-dry").trim(), "");
      assert.equal(existsSync(path.join(h.dataDir, "bots.json")), false);

      // Clean batch --dry-run exits 0
      const cleanInput = `launch --project myapp --instance antigravity --model gemini-4-neon --effort high --title "Good" --prompt "Do it" --worktree --repo-path "${h.repo}" --branch feat/clean-batch\n`;
      const clean = await cli(["batch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot"], h.env, cleanInput);
      assert.equal(clean.code, 0, clean.stdout);
      assert.equal(clean.json.ok, true);
      assert.equal(clean.json.dryRun, true);
      assert.equal(clean.json.failed, 0);
      assert.equal(clean.json.skipped, 0);

      // Individual launch --dry-run step inside a normal batch
      const stepDryInput = `launch --dry-run --project myapp --instance antigravity --model gemini-4-neon --title "Preview" --prompt "Preview it" --local\n`;
      const stepDry = await cli(["batch", "--bot", BOT_ID, "--bot-name", "CoreBot"], h.env, stepDryInput);
      assert.equal(stepDry.code, 0, stepDry.stdout);
      assert.equal(stepDry.json.ok, true);
      assert.equal(stepDry.json.steps[0].result.dryRun, true);
      assert.equal(stepDry.json.steps[0].result.workspaceStrategy.type, "root");
    } finally {
      h.cleanup();
    }
  });
});

describe("flag combinations leads lost calls to (dry-run, fake T3)", () => {
  /** A claudeAgent provider cache next to the harness's Antigravity one, with the models the pick tables name. */
  function addClaudeCache(h) {
    writeFileSync(
      path.join(h.home, ".t3", "caches", "claudeAgent.json"),
      JSON.stringify({ ...antigravityCache, instanceId: "claudeAgent", driver: "claudeAgent", models: antigravityCache.models.flatMap((m) => [m, { ...m, slug: m.slug === "claude-opus-5-5" ? "opus" : "sonnet" }]) }),
    );
  }

  it("--model auto --difficulty <n> in launch --dry-run and in batch: the pick a real launch makes, its model checked", async () => {
    const h = await setupHarness();
    try {
      addClaudeCache(h);
      const line = `launch --project myapp --title Fix --prompt Go --model auto --difficulty 3 --worktree --repo-path "${h.repo}" --branch feat/auto`;
      const res = await cli(["batch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot"], h.env, `${line}\n`);
      assert.equal(res.code, 0, res.stdout + res.stderr);
      const step = res.json.steps[0].result;
      assert.deepEqual([step.ok, step.instance, step.instanceFrom, step.model, step.pick.difficulty], [true, "claudeAgent", "auto", "sonnet", 3]);
      assert.equal(step.modelSelection.model, "sonnet");
      // A batch step that isn't a dry run itself (the batch's --dry-run is) and the CLI's own launch --dry-run agree.
      const alone = await cli(["launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot", ...splitArgs(line).slice(1)], h.env);
      assert.equal(alone.code, 0, alone.stdout + alone.stderr);
      assert.equal(alone.json.pick.instance, "claudeAgent");
      // The review loop a code-writing launch appends, with the reviewer this machine can run (no Codex cache here).
      assert.equal(alone.json.review.instance === "codex", false);
      assert.ok(alone.json.review.reviewMethod);
    } finally {
      h.cleanup();
    }
  });

  it("next --pr: prepared from the finished thread's repository (new branch or the thread's own); --worktree-path --pr checks the PR's head", async () => {
    const h = await setupHarness();
    try {
      const other = path.join(h.root, "other");
      git(h.root, "clone", "-q", path.join(h.root, "origin.git"), other);
      for (const [k, v] of [["user.name", "Alex"], ["user.email", "alex@example.com"], ["commit.gpgsign", "false"]]) git(other, "config", k, v);
      writeFileSync(path.join(other, "pr.txt"), "pr\n");
      git(other, "add", ".");
      git(other, "commit", "-qm", "pr");
      git(other, "push", "-q", "origin", "HEAD:refs/pull/7/head");
      git(h.repo, "fetch", "-q", "origin", "+refs/pull/7/head:refs/grokbot-dispatcher/pr/7");
      const botWt = path.join(h.root, `myapp-wt-${BOT_ID.slice(0, 8)}-1`);
      git(h.repo, "worktree", "add", "-q", "-b", "pr-7", botWt, "refs/grokbot-dispatcher/pr/7");
      h.shell.threads.push({ id: THREAD_ID, title: "CoreBot · PR", projectId: PROJECT_UUID, status: "idle", worktreePath: botWt });
      setBotName(BOT_ID, "CoreBot", { botsFile: path.join(h.dataDir, "bots.json") });
      upsertThread(
        { bot: BOT_ID, threadId: THREAD_ID, backend: "t3", projectId: PROJECT_UUID, instanceId: "antigravity", model: "claude-opus-5-5", worktreePath: botWt, branch: "pr-7", title: "CoreBot · PR", createdAt: "2026-10-01T00:00:00Z" },
        { dir: h.dataDir },
      );
      const nextDry = (...a) => cli(["next", "--dry-run", "--bot", BOT_ID, "--thread", THREAD_ID, "--title", "Next", "--prompt", "Go", ...a], h.env);
      for (const [args, branch, newBranch] of [[["--pr", "7"], "pr-7", false], [["--pr", "7", "--branch", "pr-7-fix"], "pr-7-fix", true]]) {
        const r = await nextDry(...args);
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.deepEqual(r.json.reused, { from: botWt, branch, newBranch, pr: 7 });
        assert.deepEqual(r.json.wouldSettle.when, "before-launch");
        assert.equal(r.json.worktree.pr.number, 7);
      }

      // launch --worktree-path at the PR's head, with --pr: used as it is (it was refused).
      const atHead = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Fix", "--prompt", "Go", "--worktree", "--worktree-path", botWt, "--branch", "pr-7", "--pr", "7",
      ], h.env);
      assert.equal(atHead.code, 0, atHead.stdout + atHead.stderr);
      assert.equal(atHead.json.worktree.action, "use-existing");
      assert.equal(atHead.json.worktree.pr.number, 7);
      // The worktree behind the PR's head: refused with the way that works.
      git(botWt, "reset", "-q", "--hard", "HEAD~1");
      const behind = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Fix", "--prompt", "Go", "--worktree", "--worktree-path", botWt, "--branch", "pr-7", "--pr", "7",
      ], h.env);
      assert.equal(behind.code, 1);
      assert.equal(behind.json.code, "worktree-not-on-pr");
      assert.match(behind.json.hint, /--repo-path <repo> --pr 7/);
    } finally {
      h.cleanup();
    }
  });
});

describe("claude backend launch --dry-run", () => {
  it("catches multiple backend and flag problems without spawning claude", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-claude-dry-"));
    try {
      const env = cliEnv(home, { GROKBOT_DISPATCHER_BACKEND: "claude" });
      const res = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--model", "sonnet", "--effort", "ultra",
        "--title", "Check", "--prompt", "Inspect.",
        "--local", "--branch", "feat/nope",
      ], env);
      assert.equal(res.code, 1);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.dryRun, true);
      assert.ok(res.json.problems.some((p) => p.check === "effort" && /--effort is one of/.test(p.error)));
      assert.ok(res.json.problems.some((p) => /--local takes no --branch/.test(p.error)));

      const ok = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--model", "sonnet", "--effort", "high",
        "--title", "Check", "--prompt", "Inspect.",
        "--local", "--project", home,
      ], env);
      assert.equal(ok.code, 0, ok.stdout + ok.stderr);
      assert.equal(ok.json.ok, true);
      assert.equal(ok.json.dryRun, true);
      assert.equal(ok.json.backend, "claude");
      assert.equal(ok.json.workspaceStrategy.type, "local");

      // Finding 10: independent checks (refuseAttachments) still run even when --runtime is invalid
      const img = path.join(home, "shot.png");
      writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const multi = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--model", "sonnet", "--runtime", "bogus", "--attach", img,
        "--title", "Check", "--prompt", "Inspect.",
        "--local", "--project", home,
      ], env);
      assert.equal(multi.code, 1);
      assert.equal(multi.json.dryRun, true);
      assert.ok(multi.json.problems.some((p) => p.check === "runtime"), "reports invalid runtime");
      assert.ok(multi.json.problems.some((p) => p.check === "attachments"), "still reports Claude refusing attachments");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("review regression coverage (dry-run side effects, keys, git probes, codex, batch)", () => {
  it("T3 dry-run never renews credentials or writes token state on 401", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gd-auth-dry-"));
    const seen = [];
    const server = createServer((req, res) => {
      seen.push({ method: req.method, url: req.url });
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: "expired" }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const home = path.join(root, "home");
      const t3Userdata = path.join(home, ".t3", "userdata");
      const t3Caches = path.join(home, ".t3", "caches");
      const dataDir = path.join(home, ".grokbot-dispatcher");
      for (const d of [t3Userdata, t3Caches, dataDir]) mkdirSync(d, { recursive: true });
      writeFileSync(path.join(t3Userdata, "server-runtime.json"), JSON.stringify({ port: server.address().port }));
      writeFileSync(path.join(t3Userdata, "model-manifest.json"), JSON.stringify({ manifest: { providers: {} } }));
      writeFileSync(path.join(t3Caches, "antigravity.json"), JSON.stringify(antigravityCache));
      const tokenPath = path.join(dataDir, "t3-shared.token");
      writeFileSync(tokenPath, `${TOKEN}\n`);

      const res = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Auth check", "--prompt", "Go", "--local",
      ], cliEnv(home));
      assert.equal(res.code, 1);
      assert.equal(res.json.dryRun, true);
      assert.ok(res.json.problems.some((p) => p.code === "auth-required"), JSON.stringify(res.json));
      assert.equal(readFileSync(tokenPath, "utf8"), `${TOKEN}\n`, "token file untouched");
      assert.equal(seen.filter((r) => r.method !== "GET").length, 0, "no renewal POST/mint request sent");
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Codex dry-run never starts the app-server daemon when stopped and accepts HTTPS image URLs", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gd-codex-dry-"));
    try {
      const home = path.join(root, "home");
      mkdirSync(home, { recursive: true });
      const marker = path.join(root, "daemon-started.flag");
      const fakeBin = path.join(root, "fake-codex.mjs");
      writeFileSync(fakeBin, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "started");\nprocess.exit(1);\n`, { mode: 0o755 });
      const env = cliEnv(home, {
        GROKBOT_DISPATCHER_BACKEND: "codex",
        CODEX_HOME: path.join(root, "codex-home"),
        GROKBOT_DISPATCHER_CODEX_BIN: fakeBin,
      });
      const res = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--model", "gpt-5.4", "--title", "Check", "--prompt", "Go", "--local",
      ], env);
      assert.equal(res.code, 1);
      assert.equal(res.json.dryRun, true);
      assert.ok(res.json.problems.some((p) => p.check === "model" && p.code === "codex-unreachable"), JSON.stringify(res.json));
      assert.equal(existsSync(marker), false, "codex daemon start was never invoked");

      // Unit-level Codex dry-run leaves URL attachment content-types unverified (warning) and rejects known non-image local files
      const okUrl = await launchThread(
        { bot: BOT_ID },
        {
          title: "CoreBot · Img",
          modelSelection: { model: "gpt-5.4" },
          workspace: { type: "worktree", path: root, branch: "feat/img" },
          prompt: "See image",
          attachments: [{ type: "url", name: "asset", path: null, source: "https://example.com/asset", unverifiedType: true }],
          dryRun: true,
        },
      );
      assert.equal(okUrl.dryRun, true);
      assert.ok(okUrl.warnings?.some((w) => /unverified during --dry-run/.test(w)), "warns that URL content-type is unverified");
      await assert.rejects(
        () =>
          launchThread(
            { bot: BOT_ID },
            {
              title: "CoreBot · Doc",
              modelSelection: { model: "gpt-5.4" },
              workspace: { type: "worktree", path: root, branch: "feat/doc" },
              prompt: "See pdf",
              attachments: [{ type: "file", name: "spec.pdf", path: path.join(root, "spec.pdf") }],
              dryRun: true,
            },
          ),
        /attaches images only/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keyed launch --dry-run reports replay, key conflict, and in-flight key without mutating command-keys.json", async () => {
    const h = await setupHarness();
    try {
      const keyFile = path.join(h.dataDir, "command-keys.json");
      const values = {
        bot: BOT_ID,
        "bot-name": "CoreBot",
        project: "myapp",
        instance: "antigravity",
        model: "claude-opus-5-5",
        title: "Keyed task",
        prompt: "Do it.",
      };
      const flags = { local: true };
      const parsed = { promptText: "Do it.", runtimeMode: null, pauseAt: undefined, group: null, pr: null };
      const { intent, digest } = buildLaunchKeySpec({ values, flags, parsed, attachmentsSum: [] });
      claimKey({ bot: BOT_ID, key: "k-done", command: "launch", digest, intent }, { file: keyFile });
      finishKey(BOT_ID, "k-done", { ok: true, threadId: THREAD_ID }, { file: keyFile });
      claimKey({ bot: BOT_ID, key: "k-run", command: "launch", digest, intent }, { file: keyFile });
      const before = readFileSync(keyFile, "utf8");

      const base = [
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Keyed task", "--prompt", "Do it.", "--local",
      ];
      // 1. Replay (returns before contacting T3 / project lookup, matching live launch order even if project is deleted)
      h.shell.projects = [];
      const replay = await cli([...base, "--key", "k-done"], h.env);
      assert.equal(replay.code, 0, replay.stdout);
      assert.equal(replay.json.wouldReplay, true);
      assert.equal(replay.json.replay.threadId, THREAD_ID);
      h.shell.projects = [{ id: PROJECT_UUID, title: "myapp", workspaceRoot: h.repo }];

      // 1b. Keyed launch with URL attachment reports unverified key match rather than false replay
      const urlKey = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Different title", "--prompt", "Different.", "--local",
        "--attach", "https://example.com/pic", "--key", "k-done",
      ], h.env);
      assert.equal(urlKey.code, 0, urlKey.stdout + urlKey.stderr);
      assert.equal(urlKey.json.wouldReplay, undefined, "must not falsely claim wouldReplay when URL digest is unverified");
      assert.equal(urlKey.json.keyVerification, "unverified");
      assert.ok(urlKey.json.warnings?.some((w) => /digest verification requires downloading URL attachments/.test(w)));

      // 2. Conflict (different title with same key)
      const conflict = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Different title", "--prompt", "Do it.", "--local", "--key", "k-done",
      ], h.env);
      assert.equal(conflict.code, 1);
      assert.ok(conflict.json.problems.some((p) => p.check === "key" && p.code === "command-key-reused"));

      // 3. In-flight
      const running = await cli([...base, "--key", "k-run"], h.env);
      assert.equal(running.code, 1);
      assert.ok(running.json.problems.some((p) => p.check === "key" && p.code === "command-key-running"));

      assert.equal(readFileSync(keyFile, "utf8"), before, "command-keys.json untouched by dry-run");
    } finally {
      h.cleanup();
    }
  });

  it("probes fresh origin branches, catches unfetched ancestry for existing branches, validates PR base & branch names", async () => {
    const h = await setupHarness();
    try {
      // Push a fresh branch and a PR ref directly from a second clone so `h.repo` hasn't fetched them
      const other = path.join(h.root, "other");
      git(h.root, "clone", "-q", path.join(h.root, "origin.git"), other);
      for (const [k, v] of [["user.name", "Alex"], ["user.email", "alex@example.com"], ["commit.gpgsign", "false"]]) {
        git(other, "config", k, v);
      }
      git(other, "checkout", "-qb", "fresh-remote");
      writeFileSync(path.join(other, "fresh.txt"), "hi\n");
      git(other, "add", ".");
      git(other, "commit", "-qm", "fresh");
      git(other, "push", "-q", "origin", "fresh-remote");
      const freshSha = git(other, "rev-parse", "HEAD").trim();

      // Push an unfetched commit to PR #7
      git(other, "push", "-q", "origin", "HEAD:refs/pull/7/head");

      // Advance `main` on origin without fetching in `h.repo`
      git(other, "checkout", "-q", "main");
      writeFileSync(path.join(other, "ahead.txt"), "v2\n");
      git(other, "add", ".");
      git(other, "commit", "-qm", "advance main");
      git(other, "push", "-q", "origin", "main");

      // 1. Fresh remote branch works as --base origin/fresh-remote without fetching!
      const freshBase = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "From fresh", "--prompt", "Go",
        "--worktree", "--repo-path", h.repo, "--branch", "feat/from-fresh", "--base", "origin/fresh-remote",
      ], h.env);
      assert.equal(freshBase.code, 0, freshBase.stdout + freshBase.stderr);
      assert.equal(freshBase.json.worktree.baseSha, freshSha);

      // 2. Existing local branch (`main` or `feature/existing`) against unfetched origin/main or unfetched PR #7 fails with dry-run-ancestry-unverified
      const unfetchedPr = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "PR check", "--prompt", "Go",
        "--worktree", "--repo-path", h.repo, "--branch", "feature/existing", "--pr", "7",
      ], h.env);
      assert.equal(unfetchedPr.code, 1);
      assert.ok(unfetchedPr.json.problems.some((p) => p.code === "dry-run-ancestry-unverified"), JSON.stringify(unfetchedPr.json));

      // 3. After fetching PR #7 locally, divergent existing branch is caught against PR #7 as explicit base
      git(h.repo, "fetch", "-q", "origin", "refs/pull/7/head");
      // Make feature/existing diverge from PR #7
      writeFileSync(path.join(h.wt, "diverge.txt"), "div\n");
      git(h.wt, "add", ".");
      git(h.wt, "commit", "-qm", "diverge");
      const fetchedPr = await cli([
        "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "PR check", "--prompt", "Go",
        "--worktree", "--repo-path", h.repo, "--branch", "feature/existing", "--pr", "7",
      ], h.env);
      assert.equal(fetchedPr.code, 1);
      assert.ok(fetchedPr.json.problems.some((p) => p.code === "worktree-not-fast-forward" || p.code === "worktree-branch-checked-out"), JSON.stringify(fetchedPr.json));

      // 4. Invalid branch name (`bad..name`) fails in both --local and --worktree dry-run
      for (const ws of [["--local"], ["--worktree", "--repo-path", h.repo]]) {
        const badBr = await cli([
          "launch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot",
          "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
          "--title", "Bad br", "--prompt", "Go", ...ws, "--branch", "bad..name",
        ], h.env);
        assert.equal(badBr.code, 1);
        assert.ok(badBr.json.problems.some((p) => p.check === "branch" && p.code === "invalid-branch"), JSON.stringify(badBr.json));
      }
    } finally {
      h.cleanup();
    }
  });

  it("next --dry-run models prospective settle so a reusable bot worktree is planned for reuse", async () => {
    const h = await setupHarness();
    try {
      // Create a bot-named worktree `<repo>-wt-b0700001-1` held by an idle, unsettled thread
      const botWt = path.join(h.root, `myapp-wt-${BOT_ID.slice(0, 8)}-1`);
      git(h.repo, "worktree", "add", "-q", "-b", "feature/bot-done", botWt, "origin/main");
      h.shell.threads.push({ id: THREAD_ID, title: "CoreBot · Done", projectId: PROJECT_UUID, status: "idle", worktreePath: botWt });
      setBotName(BOT_ID, "CoreBot", { botsFile: path.join(h.dataDir, "bots.json") });
      upsertThread(
        {
          bot: BOT_ID,
          threadId: THREAD_ID,
          backend: "t3",
          projectId: PROJECT_UUID,
          instanceId: "antigravity",
          model: "claude-opus-5-5",
          worktreePath: botWt,
          branch: "feature/bot-done",
          title: "CoreBot · Done",
          createdAt: "2026-10-01T00:00:00Z",
        },
        { dir: h.dataDir },
      );
      const res = await cli([
        "next", "--dry-run", "--bot", BOT_ID, "--thread", THREAD_ID,
        "--title", "Reuse it", "--prompt", "Go", "--branch", "feature/next-reuse",
      ], h.env);
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.equal(res.json.worktree.action, "reuse");
      assert.equal(res.json.worktree.reused, true);
    } finally {
      h.cleanup();
    }
  });

  it("project resolution prefers exact workspace match over earlier suffix and normalizes trailing slashes", () => {
    const projects = [
      { id: "p1", title: "team-app", workspaceRoot: "/repos/team/app" },
      { id: "p2", title: "root-app", workspaceRoot: "/app" },
    ];
    assert.equal(findProject(projects, "/app")?.id, "p2");
    assert.equal(findProject(projects, "/app/")?.id, "p2");
    assert.equal(resolveProject({ projects }, "/app").id, "p2");
    assert.equal(resolveProject({ projects }, "/app/").id, "p2");
  });

  it("batch --dry-run recovers from parse errors without leaking input or heredoc bodies, validates live command args, and redacts secret-shaped unknown commands", async () => {
    const h = await setupHarness();
    try {
      const batchInput = [
        `["malformed json with sensitive prompt text"`,
        `launch --title "unclosed --prompt <<END`,
        `Private prompt text that must never appear`,
        `END`,
        `settle`,
        `interrupt`,
        `project instance --instance example`,
        `threads`,
        `thread ${THREAD_ID}`,
        `project add`,
        `merge --path .`,
        `${TOKEN} --flag`,
        `launch --project myapp --instance antigravity --model gemini-4-neon --title "After" --prompt "Still checked" --local`,
      ].join("\n");
      const res = await cli(["batch", "--dry-run", "--bot", BOT_ID, "--bot-name", "CoreBot"], h.env, batchInput);
      assert.equal(res.code, 1);
      assert.equal(res.json.ran, 11, "all 11 steps checked; malformed heredoc body was skipped");
      assert.equal(res.json.skipped, 0);
      assert.equal(res.stdout.includes("Private prompt text"), false, "heredoc body never leaked into stdout");
      assert.equal(res.json.steps[0].command, "<malformed>");
      assert.equal(res.json.steps[0].result.error.includes("sensitive prompt text"), false);
      assert.equal(res.json.steps[1].command, "<malformed>");
      assert.equal(res.json.steps[2].result.ok, false);
      assert.match(res.json.steps[2].result.error, /settle requires/);
      assert.equal(res.json.steps[3].result.ok, false);
      assert.match(res.json.steps[3].result.error, /interrupt requires/);
      assert.equal(res.json.steps[4].result.ok, false);
      assert.match(res.json.steps[4].result.error, /project instance requires --project/);
      assert.equal(res.json.steps[5].result.ok, true);
      assert.equal(res.json.steps[6].result.ok, true);
      assert.equal(res.json.steps[7].result.ok, false);
      assert.match(res.json.steps[7].result.error, /project add requires/);
      assert.equal(res.json.steps[8].result.ok, false);
      assert.match(res.json.steps[8].result.error, /merge requires/);
      assert.equal(res.json.steps[9].result.ok, false);
      assert.equal(res.json.steps[9].result.error.includes(TOKEN), false, "token-shaped command redacted in error");
      assert.equal(res.json.steps[10].result.ok, true, "later launch step still validated");
    } finally {
      h.cleanup();
    }
  });

  it("next --dry-run checks settle blockers before previewing a new-branch launch", async () => {
    const liveApprovalProjection = {
      providerSessions: [{ id: "ps_1" }],
      runtimeRequests: [{ id: "req_1", kind: "approval", status: "pending", responseCapability: { type: "live", providerSessionId: "ps_1" } }],
    };
    assert.throws(() => checkSettleBlockers(liveApprovalProjection, THREAD_ID), /waiting on an approval \(req_1\)/);

    const rec = { bot: BOT_ID, threadId: THREAD_ID, backend: "t3", projectId: PROJECT_UUID, instanceId: "antigravity", model: "claude-opus-5-5", worktreePath: "/Users/me/wt", branch: "feat-old", state: "active" };
    const out = await next(
      { values: { bot: BOT_ID, thread: THREAD_ID, title: "Next", prompt: "Go", branch: "feat-new" }, flags: { "dry-run": true }, lists: {} },
      "next",
      {
        resolveThread: async () => ({
          threadId: THREAD_ID,
          worker: {
            supports: (g) => g === "organize",
            organize: {
              settle: async (_id, opts) => {
                assert.equal(opts?.dryRun, true);
                return checkSettleBlockers(liveApprovalProjection, THREAD_ID);
              },
            },
          },
        }),
        getThread: () => rec,
        selectedBackend: "t3",
        existsSync: () => true,
        launch: async () => ({ ok: true, dryRun: true }),
      },
    );
    assert.equal(out.ok, false);
    assert.ok(out.problems.some((p) => p.check === "settle" && /waiting on an approval/.test(p.error)));
  });
});
