// The hook as the CLIs run it (bin/harness-hook.mjs) and the worker launches it reroutes (lib/harness/launches.js,
// worker-brief.js, worktree-hook.js): what each answer looks like, that nothing it does can stop a thread's work, and that
// subagents and delegated tasks get their checkout from the pool.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWorktree, releaseWorktree } from "../lib/harness/worktree-hook.js";
import { readHarnessLog } from "../lib/harness/log.js";
import { dropWorkerCheckout, isWorkerActive, listWorkerCheckouts, recordWorkerCheckout } from "../lib/state/worker-checkouts.js";
import { cliEnv, withHome } from "./cli-env.js";
import { CLAUDE_SESSION_UUID, OTHER_CLAUDE_SESSION_UUID, OTHER_PROJECT_UUID, PROJECT_UUID, THREAD_ID } from "./fixtures.js";
import { makeApp, session, writeFiles } from "./harness-helpers.js";
import { tempDir } from "./helpers/temp.js";
import { gitIn } from "./repo-helpers.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Runs the hook's own process with `input` on stdin, as a CLI does; `bin`: another copy of it. */
function runEntry(where, input, { cli = "claude", bin = path.join(ROOT, "bin", "harness-hook.mjs"), env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, cli], { cwd: where.app, env: cliEnv(where.home, env) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify({ session_id: CLAUDE_SESSION_UUID, cwd: where.app, ...input }));
  });
}

const errorsIn = (where) => withHome(where.home, () => readHarnessLog(50).filter((l) => l.kind === "error"));

describe("bin/harness-hook.mjs", () => {
  const where = makeApp({ worktree: true, rules: { rules: [{ id: "one", start: true, text: "A rule." }] } });
  const tool = (command) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });

  it("answers in the JSON both CLIs read, and says nothing when there is nothing to say", async () => {
    const [start, stopped, silent] = await Promise.all([
      runEntry(where, { hook_event_name: "SessionStart", source: "startup" }, { cli: "codex" }),
      runEntry(where, tool("git stash")),
      runEntry(where, tool("ls")),
    ]);
    assert.deepEqual(JSON.parse(start.stdout), { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Rules in app:\n- A rule." } });
    const out = JSON.parse(stopped.stdout).hookSpecificOutput;
    assert.equal(out.permissionDecision, "deny");
    assert.match(out.permissionDecisionReason, /shared-stash/);
    assert.deepEqual([stopped.code, silent.code, silent.stdout], [0, 0, ""]);
  });

  it("exits 0 and says nothing for input it can't use", async () => {
    const inputs = ["", "not json", "[]", "null", { hook_event_name: "SomethingNew" }, { hook_event_name: "PreToolUse" }, { ...tool("ls"), tool_input: null }, { ...tool("ls"), cwd: "/no/such/folder" }, { ...tool(null), session_id: 7 }];
    for (const r of await Promise.all(inputs.map((input) => runEntry(where, input)))) assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""]);
  });

  it("lets the work go on when the harness itself is broken, and logs it where it can", async () => {
    const copy = tempDir("gd-broken-");
    for (const dir of ["bin", "lib", "config", "package.json"]) cpSync(path.join(ROOT, dir), path.join(copy, dir), { recursive: true });
    const bin = path.join(copy, "bin", "harness-hook.mjs");
    writeFileSync(path.join(copy, "lib", "harness", "decide.js"), "export const broken = ;\n");
    const r = await runEntry(where, tool("git stash"), { bin });
    assert.deepEqual([r.code, r.stdout], [0, ""]);
    assert.ok((await errorsIn(where)).some((l) => l.what === "hook"));
    writeFileSync(path.join(copy, "lib", "harness", "log.js"), "throw new Error('no');\n");
    assert.deepEqual(await runEntry(where, tool("git stash"), { bin }), { code: 0, stdout: "", stderr: "" });
  });

  it("gives up on a stdin that never ends", { timeout: 20_000 }, async () => {
    const child = spawn(process.execPath, [path.join(ROOT, "bin", "harness-hook.mjs"), "claude"], { env: cliEnv(where.home), stdio: ["pipe", "ignore", "ignore"] });
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0);
  });

  it("keeps working when it can't write what it remembers", async () => {
    const blocked = makeApp({ worktree: true });
    writeFiles(blocked.home, { ".grokbot-dispatcher/harness": "a file where its folder should be" });
    const r = await runEntry(blocked, tool("git stash"));
    assert.equal(r.code, 0);
    assert.match(r.stdout, /shared-stash/);
  });
});

describe("a delegated task that wants its own checkout", () => {
  const where = makeApp();
  const head = gitIn(where.app, "rev-parse", "HEAD");
  const env = { T3CODE_THREAD_ID: THREAD_ID };
  const delegate = (t, input) => t.tool("mcp__t3-code__delegate_task", { task: "Fix the cart.", isolation: "worktree", ...input });

  for (const cli of ["claude", "codex"]) {
    it(`starts shared, with the command that gets it one from the pool (${cli})`, async () => {
      const t = session(where, { cli, deps: { env, ready: () => true } });
      const target = { providerInstanceId: "x", model: "y" };
      const { input, raw, text } = await delegate(t, { target, title: "Cart" });
      assert.equal(input.isolation, "shared");
      assert.deepEqual([input.target, input.title], [target, "Cart"], "the rest of the call is as it was");
      assert.match(input.task, /^This task has its own checkout, apart from its parent's\. Get it first:\n {2}node ".*grokbot-dispatcher\.mjs" worktree --worker --ticket w[0-9a-f]{8} --repo-path \S+ --base \w+\n/);
      assert.ok(input.task.includes(`--base ${head}`), "from the parent's own commit");
      assert.ok(input.task.endsWith("\n\nFix the cart."));
      assert.match(text, /Ticket w[0-9a-f]{8}/);
      assert.equal(raw.hookSpecificOutput.permissionDecision, cli === "codex" ? "allow" : undefined, "Codex takes changed arguments only with an allow");
    });
  }

  it("is left as it is when it shares on purpose, or is for another machine or project", async () => {
    const t = session(where, { deps: { env } });
    assert.equal((await delegate(t, { isolation: "shared" })).raw, null);
    assert.equal((await delegate(t, { target: { environmentId: "other" } })).raw, null);
    assert.equal((await delegate(t, { target: { projectId: OTHER_PROJECT_UUID } })).raw, null);
    assert.ok((await delegate(t, { target: { projectId: PROJECT_UUID } })).input);
  });

  it("keeps T3's own worktree when it is for an account without these hooks", async () => {
    const asked = [];
    const t = session(where, { deps: { env, ready: (target) => (asked.push(target), false) } });
    assert.equal((await delegate(t, { target: { providerInstanceId: "x", model: "y" } })).raw, null);
    assert.equal((await delegate(t, { target: { driverKind: "codex" } })).raw, null);
    assert.deepEqual(asked.map((a) => a.providerInstanceId ?? a.driverKind), ["x", "codex"]);
    assert.ok((await delegate(t, { target: { model: "y" } })).input, "one that names none runs on its parent's");
    assert.equal(asked.length, 2);
    const real = session(where, { deps: { env } });
    assert.equal((await delegate(real, { target: { providerInstanceId: "nobody" } })).raw, null);
  });

  it("can't change its parent's checkout, before or after it has its own", async () => {
    const { input } = await delegate(session(where, { deps: { env } }), {});
    const ticket = /--ticket (w\w+)/.exec(input.task)[1];
    const worker = session(where, { id: OTHER_CLAUDE_SESSION_UUID });
    await worker.prompt(input.task);
    assert.match((await worker.edit("a.txt")).text, /has none of its own yet/);
    assert.ok((await worker.command("git commit -am x")).denied);
    for (const fine of ["git status", "git log", "ls", `node bin/grokbot-dispatcher.mjs worktree --worker --ticket ${ticket}`]) assert.equal((await worker.command(fine)).denied, false, fine);

    const own = path.join(where.root, "app-wt-worker-1");
    gitIn(where.app, "worktree", "add", "-q", "-b", "worker/x", own);
    await withHome(where.home, () => recordWorkerCheckout({ path: own, repo: where.app, branch: "worker/x", bot: "worker", ticket }));
    assert.match((await worker.edit("a.txt")).text, /this task's own is \S+app-wt-worker-1/);
    assert.equal((await worker.edit(path.join(own, "a.txt"))).denied, false);
    assert.equal((await worker.command(`cd "${own}" && git commit -am x`)).denied, false);

    const helper = session(where, { id: OTHER_CLAUDE_SESSION_UUID, agent: "h1" });
    assert.match((await helper.edit("a.txt")).text, /this task's own is/, "nor can a subagent of it");
    assert.equal((await helper.edit(path.join(own, "a.txt"))).denied, false);
    const given = path.join(where.root, "app-wt-worker-2");
    gitIn(where.app, "worktree", "add", "-q", "-b", "worker/h", given);
    await withHome(where.home, () => recordWorkerCheckout({ path: given, repo: where.app, branch: "worker/h", bot: "worker", sessionId: OTHER_CLAUDE_SESSION_UUID, agentId: "h1" }));
    assert.equal((await helper.edit(path.join(given, "a.txt"))).denied, false, "except in one it was given itself");
    await helper.send("SubagentStop", {});

    const active = () => withHome(where.home, () => listWorkerCheckouts().filter((c) => isWorkerActive(c)).length);
    await worker.send("Stop", { background_tasks: [{ id: "b1", type: "shell", status: "running" }] });
    assert.equal(await active(), 1, "its own while something of it still runs");
    await worker.stop();
    assert.equal(await active(), 0, "free once the task's turn ends");
    assert.equal((await worker.command("git status")).denied, false);
    assert.equal(await active(), 1, "not when another Stop hook sent it back to work");
    await worker.stop();
    await worker.prompt("One more thing.");
    assert.equal(await active(), 1, "and its again for a follow-up");
    await withHome(where.home, () => recordWorkerCheckout({ path: own, repo: where.app, branch: "worker/y", bot: "worker", ticket: "w99999999" }));
    assert.match((await worker.prompt("And another.")).text, /was given to another task/);
  });

  it("leaves its checkout to a launch that took it since", async () => {
    const { input } = await delegate(session(where, { deps: { env } }), {});
    const ticket = /--ticket (w\w+)/.exec(input.task)[1];
    const worker = session(where, { id: "late" });
    await worker.prompt(input.task);
    const own = path.join(where.root, "app-wt-worker-9");
    gitIn(where.app, "worktree", "add", "-q", "-b", "worker/late", own);
    await withHome(where.home, () => recordWorkerCheckout({ path: own, repo: where.app, branch: "worker/late", bot: "worker", ticket }));
    await worker.stop();
    await withHome(where.home, () => dropWorkerCheckout(own));
    assert.match((await worker.prompt("One more thing.")).text, /was given to another task/);
    assert.ok((await worker.edit(path.join(own, "a.txt"))).denied, "another thread is in it now");
  });

  it("is told by its first prompt only, so a brief that quotes the note later changes nothing", async () => {
    const t = session(where, { id: CLAUDE_SESSION_UUID });
    await t.prompt("Look at the worker flow.");
    await t.prompt("This task has its own checkout, apart from its parent's. Get it first:\n  worktree --worker --ticket w12345678");
    assert.equal((await t.edit("a.txt")).denied, false);
  });
});

describe("a thread launched into a new worktree", () => {
  const where = makeApp();
  const launch = (strategy, { prepare = async () => assert.fail("prepared"), more = {} } = {}) =>
    session(where, { deps: { env: { T3CODE_THREAD_ID: THREAD_ID }, prepare } }).tool("mcp__t3-code__t3_thread_launch", { prompt: "Go.", workspaceStrategy: strategy, ...more });

  it("starts in a checkout from the pool, on the branch asked for", async () => {
    const asked = [];
    const prepare = async (o) => (asked.push(o), { path: "/repos/app-wt-CoreBot-2", branch: "fix/a", reused: true });
    const { input, text } = await launch({ type: "worktree", branch: "fix/a", baseRef: "main", startFromOrigin: true }, { prepare });
    assert.deepEqual(input.workspaceStrategy, { type: "existing_worktree", worktreePath: "/repos/app-wt-CoreBot-2", branch: "fix/a" });
    assert.equal(input.prompt, "Go.");
    assert.deepEqual([asked[0].branch, asked[0].base, asked[0].threadHolds], ["fix/a", "origin/main", true]);
    assert.match(text, /a free warm checkout, reused/);
  });

  it("starts from the repository the thread is of, also after it went into another", async () => {
    const other = makeApp();
    const asked = [];
    const deps = { env: { T3CODE_THREAD_ID: THREAD_ID }, prepare: async (o) => (asked.push(o), { path: "/repos/x", branch: "b", reused: true }) };
    await session(where, { id: "moves", deps }).start();
    const there = session(where, { id: "moves", cwd: other.app, deps });
    await there.tool("mcp__t3-code__t3_thread_launch", { prompt: "Go.", workspaceStrategy: { type: "worktree", branch: "b" } });
    assert.deepEqual([asked[0].repoPath, asked[0].cwd], [where.app, where.app]);
    const { input } = await there.tool("mcp__t3-code__delegate_task", { task: "Go.", isolation: "worktree" });
    assert.ok(input.task.includes(`--repo-path ${where.app} `));
  });

  it("goes ahead as it was when that fails, or is for somewhere else", async () => {
    assert.equal((await launch({ type: "worktree", branch: "b" }, { prepare: async () => { throw new Error("no git"); } })).raw, null);
    assert.ok((await errorsIn(where)).some((l) => l.what === "launch t3_thread_launch"));
    assert.equal((await launch({ type: "existing_worktree", worktreePath: "/x" })).raw, null);
    assert.equal((await launch({ type: "worktree", branch: "b" }, { more: { environmentId: "other" } })).raw, null);
    assert.equal((await launch({ type: "worktree", branch: "b", repositories: [] })).raw, null);
  });
});

describe("Claude Code's own worktrees", () => {
  const create = (where, more = {}) => ({ session_id: CLAUDE_SESSION_UUID, cwd: where.app, hook_event_name: "WorktreeCreate", name: "agent-1", ...more });

  it("come from the pool, with the ignored files .worktreeinclude names, and are free once the subagent is done", async () => {
    const where = makeApp({ files: { ".worktreeinclude": "ignored/*.env\n" } });
    writeFiles(where.app, { "ignored/local.env": "A=1\n", "ignored/big.bin": "x" });
    const r = await runEntry(where, create(where), { env: { GROKBOT_DISPATCHER_BACKEND: "claude" } });
    const at = r.stdout.trim();
    assert.equal(at, path.join(where.root, "app-wt-worker-1"));
    assert.equal(gitIn(at, "branch", "--show-current"), "worktree-agent-1");
    assert.ok(existsSync(path.join(at, "ignored", "local.env")));
    assert.equal(existsSync(path.join(at, "ignored", "big.bin")), false);

    const active = () => withHome(where.home, () => listWorkerCheckouts().filter((c) => isWorkerActive(c)).length);
    await session(where, { cwd: at }).stop();
    assert.equal(await active(), 1, "a session someone opened in it keeps it between turns");
    await session(where, { cwd: at, agent: "2" }).send("SubagentStop", {});
    assert.equal(await active(), 1, "another subagent that looked around in it doesn't free it");
    await session(where, { cwd: at, agent: "1" }).send("SubagentStop", {});
    assert.equal(await active(), 0);
  });

  it("are a subagent's again when it is continued, unless someone else has them", async () => {
    const where = makeApp({ worktree: true });
    const record = () => recordWorkerCheckout({ path: where.wt, repo: where.app, branch: "feature", bot: "worker", sessionId: CLAUDE_SESSION_UUID, agentId: "a1" });
    await withHome(where.home, record);
    const agent = session(where, { cwd: where.wt, agent: "a1" });
    const active = () => withHome(where.home, () => listWorkerCheckouts().some((c) => isWorkerActive(c)));
    await agent.command("ls");
    await agent.send("SubagentStop", {});
    assert.equal(await active(), false);
    assert.equal((await agent.edit("a.txt")).denied, false);
    assert.equal(await active(), true);
    await agent.send("SubagentStop", {});
    await withHome(where.home, () => dropWorkerCheckout(where.wt));
    const { denied, text } = await agent.edit("a.txt");
    assert.ok(denied);
    assert.match(text, /given to someone else after this subagent stopped; its branch feature is kept[\s\S]*--branch feature/);
    assert.equal((await agent.command("git log")).denied, false, "it may still read");
    assert.equal((await session(where, { cwd: where.wt, agent: "a2" }).edit("a.txt")).denied, false, "one that had none is no part of this");
  });

  it("a session has a second one it works in by path as long as it is about", async () => {
    const where = makeApp({ worktree: true });
    const day = 24 * 60 * 60_000;
    const seen = (fields = {}) => recordWorkerCheckout({ path: where.wt, repo: where.app, branch: "feature", bot: "worker", sessionId: CLAUDE_SESSION_UUID, ...fields }, { nowMs: Date.now() - 23 * 60 * 60_000 });
    const tomorrow = () => withHome(where.home, () => isWorkerActive(listWorkerCheckouts()[0], { nowMs: Date.now() + day / 2 }));
    await withHome(where.home, () => seen());
    assert.equal(await tomorrow(), false);
    await session(where).prompt("Go on.");
    assert.equal(await tomorrow(), true);
    await withHome(where.home, () => seen());
    await session(where).stop();
    assert.equal(await tomorrow(), true);
    await withHome(where.home, () => seen());
    await session(where, { id: OTHER_CLAUDE_SESSION_UUID }).prompt("Go on.");
    assert.equal(await tomorrow(), false, "another session's turns say nothing of it");
  });

  it("are opened again by their name, wherever they are", async () => {
    const env = { GROKBOT_DISPATCHER_BACKEND: "claude" };
    const pool = makeApp();
    const open = async (where, name, more = env) => (await runEntry(where, create(where, { name }), { env: more })).stdout.trim();
    const first = await open(pool, "feature-x");
    writeFiles(first, { "a.txt": "half done\n" });
    assert.equal(await open(pool, "feature-x"), first);
    assert.equal(await open(pool, "feature-x", { GROKBOT_DISPATCHER_BACKEND: "no-such-backend" }), first, "also when the pool can't be used");
    const old = path.join(pool.app, ".claude", "worktrees", "feature-y");
    gitIn(pool.app, "worktree", "add", "-q", "-b", "worktree-feature-y", old);
    assert.equal(await open(pool, "feature-y"), old, "one Claude Code made before the hooks");
  });

  it("start where worktree.baseRef says", async () => {
    const bases = async (where) => {
      const asked = [];
      await createWorktree(create(where), { env: { CLAUDE_CONFIG_DIR: where.home }, prepare: async (o) => (asked.push(o.base), { path: where.root }) });
      return asked[0];
    };
    const where = makeApp();
    assert.equal(await bases(where), "HEAD", "no origin to start from");
    mkdirSync(path.join(where.app, ".git", "refs", "remotes", "origin"), { recursive: true });
    writeFileSync(path.join(where.app, ".git", "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n");
    assert.equal(await bases(where), "origin/HEAD");
    writeFiles(where.app, { ".claude/settings.json": { worktree: { baseRef: "head" } } });
    assert.equal(await bases(where), "HEAD");
  });

  it("are a plain git worktree when the pool can't be used, and a failure only when git makes none", async () => {
    const where = makeApp();
    const env = { GROKBOT_DISPATCHER_BACKEND: "no-such-backend" };
    const r = await runEntry(where, create(where), { env });
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), path.join(where.app, ".claude", "worktrees", "agent-1"));
    assert.equal(gitIn(r.stdout.trim(), "branch", "--show-current"), "worktree-agent-1");
    assert.equal((await runEntry(where, create(where, { cwd: where.root, name: "x" }), { env })).code, 1);
  });

  it("fail with git's words, without the login a remote's URL may have in them", async () => {
    const where = makeApp();
    const login = `alex:${"x".repeat(12)}`;
    writeFileSync(path.join(where.app, ".git", "hooks", "post-checkout"), `#!/bin/sh\necho "cannot fetch https://${login}@lfs.example.com/app" >&2\nexit 1\n`, { mode: 0o755 });
    const r = await runEntry(where, create(where), { env: { GROKBOT_DISPATCHER_BACKEND: "no-such-backend" } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /cannot fetch .*lfs\.example\.com/);
    assert.ok(!r.stderr.includes(login));
  });

  it("stay when Claude Code is done with them, marked free", async () => {
    const where = makeApp({ worktree: true });
    await withHome(where.home, () => {
      recordWorkerCheckout({ path: where.wt, repo: where.app, branch: "feature", bot: "worker", sessionId: CLAUDE_SESSION_UUID });
      releaseWorktree({ hook_event_name: "WorktreeRemove", session_id: CLAUDE_SESSION_UUID, worktree_path: where.wt });
      assert.equal(isWorkerActive(listWorkerCheckouts()[0]), false);
    });
    assert.ok(existsSync(path.join(where.wt, "a.txt")));
  });

  it("stay someone else's when the one before is only now done with them", async () => {
    const where = makeApp({ worktree: true });
    await withHome(where.home, () => {
      const late = (session_id) => releaseWorktree({ hook_event_name: "WorktreeRemove", session_id, worktree_path: where.wt });
      recordWorkerCheckout({ path: where.wt, repo: where.app, branch: "feature", bot: "worker", sessionId: OTHER_CLAUDE_SESSION_UUID, agentId: "b1" });
      late(CLAUDE_SESSION_UUID);
      assert.equal(isWorkerActive(listWorkerCheckouts()[0]), true);
      late(OTHER_CLAUDE_SESSION_UUID);
      assert.equal(isWorkerActive(listWorkerCheckouts()[0]), true, "a subagent's is free when that one stops");
    });
    assert.ok(existsSync(path.join(where.wt, "a.txt")));
  });

  it("are removed when Claude Code made them itself, unless there is something in them", async () => {
    const where = makeApp({ worktree: true });
    const made = (name) => {
      const at = path.join(where.app, ".claude", "worktrees", name);
      gitIn(where.app, "worktree", "add", "-q", "-b", `worktree-${name}`, at);
      return at;
    };
    const [clean, dirty] = [made("clean"), made("dirty")];
    writeFiles(dirty, { "a.txt": "changed\n" });
    const remove = (at) => withHome(where.home, () => releaseWorktree({ hook_event_name: "WorktreeRemove", worktree_path: at }));
    for (const at of [clean, dirty, where.wt, where.app]) await remove(at);
    assert.deepEqual([clean, dirty, where.wt, where.app].map((at) => existsSync(path.join(at, "a.txt"))), [false, true, true, true], "a worktree anywhere else isn't Claude Code's to remove");
    assert.match(gitIn(where.app, "branch", "--list", "worktree-clean"), /worktree-clean/, "its branch stays");
  });
});
