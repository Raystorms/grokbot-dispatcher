/**
 * launch, its dry run and next all run the launch stages (lib/cli/launch/stages/index.js, STAGES) rather than copies
 * of them: a stage added only here (passed as `deps.stages`) runs in each, at its place in the order, with what the
 * stages before it patched in, and next runs its own resolve stage first.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { run as next } from "../lib/cli/commands/next.js";
import { STAGES } from "../lib/cli/launch/stages/index.js";
import { setBotName } from "../lib/state/bots.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";
import { freshFx, goldenBackend } from "./golden-helpers.js";

let fx;
const fake = goldenBackend("stage-reach", () => fx);

/** A stage of the test's own, after `review`: notes each call with what it saw on the context. */
function probe(seen) {
  const note = (how) => (ctx) => {
    seen.push({ how, reviewed: "reviewer" in ctx, flagged: "parsed" in ctx, next: ctx.next?.threadId ?? null });
    return { probed: true };
  };
  return { name: "probe", run: note("run"), dryRun: note("dryRun") };
}

/** STAGES with the probe right after `review`. */
function withProbe(seen) {
  const at = STAGES.findIndex((s) => s.name === "review") + 1;
  return [...STAGES.slice(0, at), probe(seen), ...STAGES.slice(at)];
}

const values = (extra = {}) => ({ bot: BOT_ID, project: "proj_1", instance: "claudeAgent", model: "opus", title: "Fix the build", prompt: "Fix it.", review: "off", ...extra });

async function inHome(fn) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-stage-reach-"));
  const unregister = registerBackend(fake);
  try {
    return await withHome(home, async () => {
      process.env[BACKEND_ENV] = fake.name;
      mkdirSync(path.join(home, "repo"));
      setBotName(BOT_ID, "CoreBot");
      fx = freshFx(home);
      return await fn(home);
    });
  } finally {
    unregister();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("a stage added only in a test runs in launch, its dry run and next", () => {
  it("launch runs its run after the stages before it, and still makes the thread", async () => {
    const seen = [];
    const out = await inHome(() => launch({ values: values(), flags: {}, lists: {} }, "launch", { stages: withProbe(seen) }));
    assert.deepEqual(seen, [{ how: "run", reviewed: true, flagged: true, next: null }]);
    assert.equal(out.ok, true);
    assert.equal(out.threadId, "th_1");
  });

  it("launch --dry-run runs its dryRun, and still reports", async () => {
    const seen = [];
    const out = await inHome(() => launch({ values: values(), flags: { "dry-run": true }, lists: {} }, "launch", { stages: withProbe(seen) }));
    assert.deepEqual(seen, [{ how: "dryRun", reviewed: true, flagged: true, next: null }]);
    assert.deepEqual([out.ok, out.dryRun, out.model], [true, true, "opus"]);
  });

  it("next runs it after its own resolve stage, real and dry", async () => {
    const seen = [];
    const settled = [];
    const out = await inHome(async () => {
      upsertThread({ bot: BOT_ID, threadId: "th_done", backend: fake.name, projectId: "proj_1", instanceId: "claudeAgent", model: "opus", title: "CoreBot · Done" });
      const parsed = (flags) => ({ values: { bot: BOT_ID, thread: "th_done", title: "Next", prompt: "Go.", review: "off" }, flags, lists: {} });
      const deps = { stages: withProbe(seen), organizeThread: async ({ thread }) => (settled.push(thread), { ok: true, threadId: thread }) };
      const real = await next(parsed({}), "next", deps);
      const dry = await next(parsed({ "dry-run": true }), "next", deps);
      return { real, dry };
    });
    assert.deepEqual(seen, [
      { how: "run", reviewed: true, flagged: true, next: "th_done" },
      { how: "dryRun", reviewed: true, flagged: true, next: "th_done" },
    ]);
    assert.deepEqual([out.real.ok, out.real.threadId, out.real.settledThreadId], [true, "th_1", "th_done"]);
    assert.deepEqual([out.dry.ok, out.dry.dryRun, out.dry.wouldSettle], [true, true, { threadId: "th_done", when: "after-launch" }]);
    assert.deepEqual(settled, ["th_done"], "only the real next settled");
  });

  it("a stage the test adds can stop each of them, as a stage of STAGES can", async () => {
    const stop = { name: "stop", run: () => ({ output: undefined }), dryRun: () => undefined };
    const refuse = () => {
      throw Object.assign(new Error("refused by the test's stage"), { code: "launch-invalid" });
    };
    const refusing = [STAGES[0], { name: "refuse", run: refuse, dryRun: refuse }, ...STAGES.slice(1)];
    await inHome(async (home) => {
      await assert.rejects(launch({ values: values(), flags: {}, lists: {} }, "launch", { stages: refusing }), /refused by the test's stage/);
      await assert.rejects(launch({ values: values(), flags: { "dry-run": true }, lists: {} }, "launch", { stages: refusing }), /refused by the test's stage/);
      await assert.rejects(launch({ values: values(), flags: {}, lists: {} }, "launch", { stages: [STAGES[0], stop] }), /launch ended without output/);
      // next on a new branch settles first: the launch that fails after it says so; a dry run reports it as the launch's problem.
      mkdirSync(path.join(home, "wt"));
      upsertThread({ bot: BOT_ID, threadId: "th_done", backend: fake.name, projectId: "proj_1", instanceId: "claudeAgent", model: "opus", worktreePath: path.join(home, "wt"), branch: "feature", title: "CoreBot · Done" });
      const parsed = (flags) => ({ values: { bot: BOT_ID, thread: "th_done", branch: "feature-2", title: "Next", prompt: "Go.", review: "off" }, flags, lists: {} });
      const settled = [];
      const deps = { stages: refusing, organizeThread: async ({ thread }) => (settled.push(thread), { ok: true, threadId: thread }) };
      await assert.rejects(next(parsed({}), "next", deps), /refused by the test's stage \(thread th_done was settled before the launch\)/);
      assert.deepEqual(settled, ["th_done"]);
      const dry = await next(parsed({ "dry-run": true }), "next", deps);
      assert.deepEqual([dry.ok, dry.dryRun, dry.problems], [false, true, [{ check: "launch", error: "refused by the test's stage", fix: "Fix the launch flags and try again.", code: "launch-invalid" }]]);
      assert.equal(fx.launched.length, 0, "no thread was made");
    });
  });
});

describe("next --dry-run reports a launch that can't be set up with its own problems", () => {
  it("a backend that can't be selected for the launch is a launch problem, after next's", async () => {
    const out = await inHome(async () => {
      process.env[BACKEND_ENV] = "no-such-backend";
      return next({ values: { thread: "th_done", title: "Next", prompt: "Go." }, flags: { "dry-run": true }, lists: {} }, "next", {});
    });
    assert.deepEqual([out.ok, out.dryRun], [false, true]);
    assert.deepEqual(out.problems.map((p) => p.check), ["required", "launch"]);
    assert.match(out.problems[1].error, /no-such-backend/);
  });
});
