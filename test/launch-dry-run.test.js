import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cliEnv } from "./cli-env.js";
import { BOT_ID, OTHER_THREAD_ID, PROJECT_UUID, THREAD_ID } from "./fixtures.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { setBotName } from "../lib/state/bots.js";
import { run as next } from "../lib/cli/commands/next.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "grokbot-dispatcher.mjs");
const TOKEN = `${"a".repeat(20)}.${"b".repeat(20)}`;
const antigravityCache = JSON.parse(readFileSync(new URL("./fixtures/t3-caches/antigravity.json", import.meta.url), "utf8"));

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

function cli(args, env, input) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [BIN, ...args], { env, encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
      let json = null;
      try {
        json = JSON.parse(stdout.trim().split("\n").pop() ?? "");
      } catch {
        json = null;
      }
      resolve({ code: error ? error.code : 0, json, stdout, stderr });
    });
    if (input !== undefined) {
      child.stdin.end(input);
    }
  });
}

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
  return { root, repo, wt, home, dataDir, env, seen, cleanup };
}

describe("launch --dry-run and multi-problem validation", () => {
  it("regression 1: catches --skip-lfs with --worktree-path with an actionable fix (dry-run and real launch)", async () => {
    const h = await setupHarness();
    try {
      const baseArgs = [
        "launch", "--bot", BOT_ID, "--bot-name", "CoreBot",
        "--project", "myapp", "--instance", "antigravity", "--model", "claude-opus-5-5",
        "--title", "Fix bug", "--prompt", "Investigate.",
        "--worktree", "--worktree-path", h.wt, "--branch", "feature/existing", "--skip-lfs",
      ];
      const dry = await cli([...baseArgs, "--dry-run"], h.env);
      assert.equal(dry.code, 1);
      assert.equal(dry.json.ok, false);
      assert.equal(dry.json.dryRun, true);
      assert.equal(dry.json.problems.length, 1);
      assert.equal(dry.json.problems[0].check, "flags");
      assert.match(dry.json.problems[0].error, /--skip-lfs can't be used with --worktree-path/);
      assert.match(dry.json.problems[0].fix, /Drop --skip-lfs/);
      assert.equal(existsSync(path.join(h.dataDir, "bots.json")), false, "dry-run writes no bots.json");

      const seenAfterDry = h.seen.length;
      assert.ok(seenAfterDry >= 1, "dry-run checked T3");
      const real = await cli(baseArgs, h.env);
      assert.equal(real.code, 1);
      assert.equal(real.json.ok, false);
      assert.match(real.json.error, /--skip-lfs can't be used with --worktree-path/);
      assert.equal(h.seen.length, seenAfterDry, "only dry-run checked T3; real launch rejected before contacting T3");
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
        "--worktree", "--worktree-path", h.wt, "--skip-lfs",
      ];

      // Real launch reports all flag + model problems together without contacting T3 or touching git
      const real = await cli(badArgs, h.env);
      assert.equal(real.code, 1);
      assert.equal(real.json.ok, false);
      assert.equal(real.json.code, "launch-invalid");
      assert.equal(real.json.problems.length, 3);
      assert.ok(real.json.problems.some((p) => /--worktree-path needs --branch/.test(p.error) && /feature\/existing/.test(p.fix)));
      assert.ok(real.json.problems.some((p) => /--skip-lfs can't be used with --worktree-path/.test(p.error) && /Drop --skip-lfs/.test(p.fix)));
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
      ], h.env);
      assert.equal(existingDry.code, 0, existingDry.stdout);
      assert.equal(existingDry.json.ok, true);
      assert.equal(existingDry.json.worktree.action, "use-existing");
      assert.equal(existingDry.json.branch, "feature/existing");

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

      // next --dry-run catches --skip-lfs (inherited --worktree-path!) + bad --effort together
      const bad = await cli([
        "next", "--dry-run", "--bot", BOT_ID, "--thread", THREAD_ID,
        "--title", "Broken", "--prompt", "Try.", "--skip-lfs", "--effort", "xhigh",
      ], h.env);
      assert.equal(bad.code, 1);
      assert.equal(bad.json.ok, false);
      assert.equal(bad.json.dryRun, true);
      assert.ok(bad.json.problems.some((p) => /--skip-lfs can't be used with --worktree-path/.test(p.error)));
      assert.ok(bad.json.problems.some((p) => /Invalid effort "xhigh"/.test(p.error)));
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
        `launch --project myapp --instance antigravity --model claude-opus-5-5 --effort xhigh --title "Bad" --worktree --worktree-path "${h.wt}" --skip-lfs --prompt <<P1`,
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
      assert.ok(step2.problems.some((p) => /--skip-lfs can't be used with --worktree-path/.test(p.error)));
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
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
