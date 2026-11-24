import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { launchContext, runStages } from "../lib/cli/launch/pipeline.js";
import { finish, problem, stopOf } from "../lib/cli/launch/result.js";
import { STAGES } from "../lib/cli/launch/stages/index.js";
import { setBotName } from "../lib/state/bots.js";
import { withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";

/** Stages that note each call in `ran`, the second returning `second(ctx)`. */
function stagesWith(second, ran) {
  return [
    { name: "one", run: (ctx) => (ran.push("one"), { a: 1, seen: [...(ctx.seen ?? []), "one"] }) },
    { name: "two", run: (ctx) => (ran.push("two"), second(ctx)) },
    { name: "three", run: (ctx) => (ran.push("three"), { output: { ok: true, a: ctx.a, b: ctx.b } }) },
  ];
}

describe("launch pipeline (lib/cli/launch/pipeline.js)", () => {
  it("runs every stage in order, each seeing the patches before it, and ends with the context's output", async () => {
    const ran = [];
    const end = await runStages({}, { stages: stagesWith((ctx) => ({ b: ctx.a + 1 }), ran) });
    assert.deepEqual(ran, ["one", "two", "three"]);
    assert.equal(end.stage, null);
    assert.deepEqual(end.output, { ok: true, a: 1, b: 2 });
    assert.equal(end.error, undefined);
  });

  it("a stage that returns a problem stops the pipeline there: no later stage runs, and the error is the result", async () => {
    const ran = [];
    const error = Object.assign(new Error("refused"), { code: "launch-invalid" });
    const end = await runStages({}, { stages: stagesWith(() => problem(error), ran) });
    assert.deepEqual(ran, ["one", "two"]);
    assert.equal(end.stage, "two");
    assert.equal(end.error, error);
    assert.equal(end.output, undefined);
    assert.equal(end.ctx.a, 1, "the patches before it were applied");
    assert.equal("b" in end.ctx, false);
  });

  it("a stage that finishes stops the pipeline there with its output (a replay, a hold)", async () => {
    const ran = [];
    const end = await runStages({}, { stages: stagesWith(() => finish({ ok: true, held: true }), ran) });
    assert.deepEqual(ran, ["one", "two"]);
    assert.equal(end.stage, "two");
    assert.deepEqual(end.output, { ok: true, held: true });
    assert.equal(end.error, undefined);
  });

  it("nothing returned changes nothing, and a patch is never taken for a problem", async () => {
    const ran = [];
    const end = await runStages({}, { stages: stagesWith(() => undefined, ran) });
    assert.deepEqual(ran, ["one", "two", "three"]);
    assert.deepEqual(end.output, { ok: true, a: 1, b: undefined });
    assert.equal(stopOf({ error: new Error("x"), output: {} }), null);
    assert.equal(stopOf(undefined), null);
  });

  it("a dry run calls each stage's dryRun and skips a stage without one", async () => {
    const ran = [];
    const stages = [
      { name: "one", run: () => ran.push("one run"), dryRun: () => (ran.push("one dry"), { a: 1 }) },
      { name: "two", run: () => ran.push("two run") },
      { name: "three", run: () => ran.push("three run"), dryRun: (ctx) => (ran.push("three dry"), finish({ ok: true, dryRun: true, a: ctx.a })) },
    ];
    const end = await runStages({}, { stages, dryRun: true });
    assert.deepEqual(ran, ["one dry", "three dry"]);
    assert.deepEqual(end.output, { ok: true, dryRun: true, a: 1 });
  });

  it("runs STAGES by default: a launch whose flags are refused stops at the flags stage", async () => {
    const calls = [];
    const fake = {
      name: "pipeline",
      connect: async () => ({}),
      turns: {
        launchOptions: () => ({ required: [] }),
        launch: async () => calls.push("launch"),
        send: async () => ({}),
        landing: async () => ({}),
        wait: async () => ({}),
      },
      models: {
        validate: (_s, args) => (calls.push("validate"), { modelSelection: { model: args.model }, warnings: [] }),
        instanceOf: async () => null,
        set: async () => ({}),
      },
    };
    assert.equal(STAGES[0].name, "flags");
    const home = mkdtempSync(path.join(tmpdir(), "gd-launch-pipeline-"));
    const unregister = registerBackend(fake);
    try {
      const end = await withHome(home, () => {
        process.env[BACKEND_ENV] = "pipeline";
        setBotName(BOT_ID, "CoreBot");
        const values = { bot: BOT_ID, model: "m1", title: "Fix", prompt: "Fix it.", colour: "red" };
        return runStages(launchContext({ values, flags: {}, lists: {} }, { cleanup() {} }));
      });
      assert.equal(end.stage, "flags");
      assert.match(end.error.message, /Unknown launch option "--colour"/);
      assert.equal("key" in end.ctx, false, "the key stage never ran");
      assert.deepEqual(calls, ["validate"], "no thread was made");
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
