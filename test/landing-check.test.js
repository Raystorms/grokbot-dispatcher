// Finished work against what landed meanwhile (lib/repo/landing-check.js), on real repositories: what counts as a
// conflict, and that no checkout is touched; then who is told of one: the thread (lib/watcher/core/nudges.js), the worker
// (lib/harness/hook.js) and the bot.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkLanding } from "../lib/repo/landing-check.js";
import { landedConflicts } from "../lib/repo/overlap.js";
import { runProcess } from "../lib/repo/run.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { listWorkerCheckouts, recordWorkerCheckout } from "../lib/state/worker-checkouts.js";
import { conflictFiles, resolveMessage } from "../lib/wake/landing.js";
import { threadLanding } from "../lib/watcher/landing.js";
import { createOverlapWatch } from "../lib/watcher/overlap-watch.js";
import { cliEnv, runCli, withHome } from "./cli-env.js";
import { BOT_ID, CLAUDE_SESSION_UUID } from "./fixtures.js";
import { session } from "./harness-helpers.js";
import { removeAtEnd } from "./helpers/temp.js";
import { commitFile, gitIn, makeRepos } from "./repo-helpers.js";

const LINES = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
/** The file's 12 lines with some changed (`{ 3: "text" }`; text with a line break adds lines). */
const lines = (changes = {}) => `${LINES.map((l, i) => changes[i + 1] ?? l).join("\n")}\n`;
const pointer = (c) => `version https://git-lfs.github.com/spec/v1\noid sha256:${c.repeat(64)}\nsize 9\n`;

describe("finished work against what landed", () => {
  let r;
  beforeEach(() => {
    r = makeRepos();
    removeAtEnd(r.root);
    gitIn(r.app, "remote", "set-head", "origin", "main");
    // Whoever runs the tests may have git-lfs: its filter stays out of them.
    for (const [k, v] of [["clean", "cat"], ["smudge", "cat"], ["process", ""], ["required", "false"]]) gitIn(r.app, "config", `filter.lfs.${k}`, v);
    commitFile(r.app, "code.txt", lines());
    commitFile(r.app, "art.bin", pointer("a"), { push: "main" });
    gitIn(r.wt, "merge", "-q", "main");
  });
  const work = (text, file = "code.txt") => commitFile(r.wt, file, text);
  const land = (text, file = "code.txt") => commitFile(r.app, file, text, { push: "main" });
  const conflicts = async (opts) => (await checkLanding(r.wt, opts))?.conflicts;

  it("conflicts where both changed the same lines, and says which", async () => {
    work(lines({ 5: "mine", 6: "mine" }));
    land(lines({ 6: "theirs", 7: "theirs" }));
    assert.deepEqual(await checkLanding(r.wt), { target: "origin/main", conflicts: [{ file: "code.txt", lines: [6, 6] }] });
  });

  it("doesn't count edits that can both be kept: other lines, the next line, two entries added at one place", async () => {
    work(lines({ 2: "mine", 5: "mine", 12: "line 12\nmy entry" }));
    land(lines({ 6: "theirs", 9: "theirs", 12: "line 12\ntheir entry" }));
    assert.throws(() => gitIn(r.wt, "merge-tree", "--write-tree", "origin/main", "HEAD"), "git itself calls it a conflict");
    assert.deepEqual(await conflicts(), []);
    land(lines({ 5: "theirs", 6: "theirs", 9: "theirs", 12: "line 12\ntheir entry" }));
    assert.deepEqual(await conflicts(), [{ file: "code.txt", lines: [5, 5] }], "but one real one among them does");
  });

  it("doesn't count the same edit made on both sides", async () => {
    work(lines({ 5: "same", 8: "mine" }));
    land(lines({ 5: "same", 9: "theirs" }));
    assert.deepEqual(await conflicts(), []);
  });

  it("counts a file deleted on one side and changed on the other, and two new files of one name", async () => {
    work("mine\n", "new.txt");
    gitIn(r.wt, "rm", "-q", "code.txt");
    gitIn(r.wt, "commit", "-q", "-m", "drop it");
    land("theirs\n", "new.txt");
    land(lines({ 1: "theirs" }));
    assert.deepEqual(await conflicts(), [{ file: "code.txt", lines: null }, { file: "new.txt", lines: null }]);
  });

  it("compares Git LFS files by their pointers, and runs no filter or merge driver", async () => {
    commitFile(r.app, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n*.txt merge=mine\n", { push: "main" });
    gitIn(r.wt, "merge", "-q", "main");
    work(pointer("b"), "art.bin");
    work(lines({ 5: "mine" }));
    land(pointer("c"), "art.bin");
    land(lines({ 5: "theirs" }));
    const ran = path.join(r.root, "ran");
    for (const key of ["filter.lfs.smudge", "filter.lfs.clean", "merge.lfs.driver", "merge.mine.driver"]) gitIn(r.app, "config", key, `touch '${ran}'; exit 0`);
    assert.deepEqual(await conflicts(), [{ file: "art.bin", lines: null }, { file: "code.txt", lines: [5, 5] }]);
    assert.equal(readdirSync(r.root).includes("ran"), false);
  });

  it("takes in what isn't committed yet, and leaves every checkout, index and branch as it was", async () => {
    writeFileSync(path.join(r.wt, "code.txt"), lines({ 5: "mine, not committed" }));
    writeFileSync(path.join(r.wt, "draft.txt"), "new\n");
    land(lines({ 5: "theirs" }));
    const state = () => [r.wt, r.app].map((at) => [gitIn(at, "status", "--porcelain=v2", "--branch"), gitIn(at, "ls-files", "-s"), readdirSync(at)]).concat(gitIn(r.app, "for-each-ref"));
    const before = state();
    assert.deepEqual(await conflicts(), [{ file: "code.txt", lines: [5, 5] }]);
    assert.deepEqual(state(), before);
  });

  it("has nothing to say of a checkout with no work of its own, or on the target itself", async () => {
    gitIn(r.wt, "checkout", "-q", "-b", "reading", "main");
    land(lines({ 5: "theirs" }));
    assert.equal(await checkLanding(r.wt), null);
    assert.equal(await checkLanding(r.app), null);
    assert.equal(await checkLanding(path.join(r.root, "gone")), null);
  });

  it("fetches what landed elsewhere, and goes by the last fetch when origin can't be reached", async () => {
    work(lines({ 5: "mine" }));
    const before = gitIn(r.app, "rev-parse", "origin/main");
    gitIn(r.app, "checkout", "-q", "-b", "elsewhere");
    commitFile(r.app, "code.txt", lines({ 5: "theirs" }), { push: "elsewhere:main" });
    gitIn(r.app, "update-ref", "refs/remotes/origin/main", before);
    assert.deepEqual(await conflicts(), []);
    assert.deepEqual(await conflicts({ fetch: true }), [{ file: "code.txt", lines: [5, 5] }]);
    gitIn(r.app, "remote", "set-url", "origin", path.join(r.root, "no-such.git"));
    assert.equal((await checkLanding(r.wt, { fetch: true })).fetched, false);
  });

  it("checks against the branch the work lands on: a launch's base, a worker's parent branch", async () => {
    work(lines({ 5: "mine" }));
    gitIn(r.app, "checkout", "-q", "-b", "release");
    commitFile(r.app, "code.txt", lines({ 5: "on release" }), { push: "release" });
    assert.deepEqual(await conflicts(), []);
    assert.deepEqual(await checkLanding(r.wt, { into: "origin/release" }), { target: "origin/release", conflicts: [{ file: "code.txt", lines: [5, 5] }] });
    commitFile(r.app, "code.txt", lines({ 7: "only local" }));
    assert.deepEqual(await checkLanding(r.wt, { into: "release" }), { target: "release", conflicts: [] }, "the local branch, when it is further on");
    assert.equal((await checkLanding(r.wt, { into: "feature" })).target, "origin/main", "its own branch is no target");
    await withHome(r.home, async () => {
      upsertThread({ bot: BOT_ID, threadId: "th_1", title: "One", worktreePath: r.wt, branch: "feature", base: "origin/release" });
      upsertThread({ bot: BOT_ID, threadId: "th_2", title: "Next on it", worktreePath: r.wt, branch: "feature" });
      for (const threadId of ["th_1", "th_2"]) assert.equal((await threadLanding({ threadId, worktreePath: r.wt })).target, "release");
    });
  });

  it("lets no git it started run on past its time, the one that reads uncommitted work included", async () => {
    writeFileSync(path.join(r.wt, "code.txt"), lines({ 5: "mine, not committed" }));
    const asked = [];
    const run = (cmd, args, opts) => (asked.push([args.includes("add"), opts.timeoutMs]), runProcess(cmd, args, opts));
    await checkLanding(r.wt, { timeoutMs: 9_000 }, { run });
    assert.ok(asked.some(([add]) => add));
    assert.deepEqual(asked.filter(([, ms]) => !(ms <= 9_000)), []);
  });

  it("is asked for with `worktree --landing`", async () => {
    work(lines({ 5: "mine" }));
    land(lines({ 5: "theirs" }));
    const cli = async (...args) => (await runCli(["worktree", "--landing", "--repo-path", ...args], { home: r.home })).json;
    assert.deepEqual((await cli(r.wt)).landing.conflicts, [{ file: "code.txt", lines: [5, 5] }]);
    assert.equal((await cli(r.app)).landing, null);
  });

  describe("of a worker", () => {
    const at = () => ({ app: r.app, home: r.home });
    const subagent = (opts) => session(at(), { id: CLAUDE_SESSION_UUID, agent: "a1", ...opts });
    const record = () => withHome(r.home, () => listWorkerCheckouts()[0]);
    beforeEach(() => withHome(r.home, () => recordWorkerCheckout({ path: r.wt, repo: r.app, branch: "feature", into: "main", bot: BOT_ID, sessionId: CLAUDE_SESSION_UUID, agentId: "a1" })));

    for (const cli of ["claude", "codex"]) {
      it(`sends it back once to resolve a conflict before it is done (${cli})`, async () => {
        work(lines({ 5: "mine" }));
        land(lines({ 5: "theirs" }));
        const agent = subagent({ cli });
        const { raw } = await agent.send("SubagentStop", {});
        assert.equal(raw.decision, "block");
        assert.match(raw.reason, /conflicts with what has landed on origin\/main meanwhile: code\.txt \(line 5\)/);
        assert.equal((await record()).doneAt, undefined, "its checkout is still its own");
        // It goes on without resolving it: not told again, and its bot hears of it.
        assert.equal((await agent.send("SubagentStop", {})).raw, null);
        assert.ok((await record()).doneAt);
        const sent = [];
        await withHome(r.home, async () => {
          assert.deepEqual(landedConflicts().map((o) => o.between.map((l) => [l.branch, Boolean(l.landed)])), [[["feature", false], ["origin/main", true]]]);
          const watch = createOverlapWatch({ log: () => {}, canSend: () => true, readConfig: () => ({ bots: { [BOT_ID]: {} } }), deliver: async (_e, wake) => (sent.push(wake.payload), { ok: true }) });
          await watch.look();
          await watch.look();
        });
        assert.equal(sent.length, 1);
        assert.match(sent[0].next, /finished work still conflicts with what landed/);
        assert.equal((await runCli(["worktree", "--overlaps", "--repo-path", r.app], { home: r.home })).json.overlaps.length, 1);
      });
    }

    it("is done at once when it has none, and after it resolved one", async () => {
      work(lines({ 5: "mine" }));
      assert.equal((await subagent().send("SubagentStop", {})).raw, null);
      assert.deepEqual((await record()).landing, { target: "origin/main", conflicts: [] });
      land(lines({ 5: "theirs" }));
      assert.equal((await subagent().send("SubagentStop", {})).raw.decision, "block");
      assert.throws(() => gitIn(r.wt, "merge", "-q", "origin/main"));
      commitFile(r.wt, "code.txt", lines({ 5: "both" }));
      assert.equal((await subagent().send("SubagentStop", {})).raw, null);
      await withHome(r.home, () => assert.deepEqual(landedConflicts(), []));
    });

    it("is told through the real hook too when the check takes longer than other events may", { skip: process.platform === "win32" && "a shell script stands in for git" }, async () => {
      work(lines({ 5: "mine" }));
      land(lines({ 5: "theirs" }));
      const bin = path.join(r.root, "bin");
      mkdirSync(bin);
      const git = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *merge-tree*) sleep 4.5;; esac\nexec '${git}' "$@"\n`, { mode: 0o755 });
      const hook = fileURLToPath(new URL("../bin/harness-hook.mjs", import.meta.url));
      const input = JSON.stringify({ session_id: CLAUDE_SESSION_UUID, agent_id: "a1", cwd: r.app, hook_event_name: "SubagentStop" });
      const out = execFileSync(process.execPath, [hook, "claude"], { input, env: cliEnv(r.home, { PATH: `${bin}:${process.env.PATH}` }), encoding: "utf8" });
      assert.equal(JSON.parse(out).decision, "block");
    });

    it("is never held up by a check that fails", async () => {
      const failing = subagent({ deps: { checkLanding: async () => Promise.reject(new Error("git is too old")) } });
      assert.equal((await failing.send("SubagentStop", {})).raw, null);
      assert.ok((await record()).doneAt);
    });
  });
});

describe("what is said of a conflict", () => {
  it("names the files, a few of many", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ file: `f${i}.txt`, lines: null }));
    assert.equal(conflictFiles({ conflicts: [{ file: "a.js", lines: [4, 9] }, { file: "b.psd", lines: null }] }), "a.js (lines 4-9), b.psd");
    assert.match(conflictFiles({ conflicts: many }), / and 2 more$/);
    assert.match(resolveMessage({ target: "origin/main", conflicts: many }), /merge origin\/main into your branch \(no rebase, no force-push\)/);
  });
});
