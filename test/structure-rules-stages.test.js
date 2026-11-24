// The launch-stage runner rule (test/structure-rules-stages.js stageRunnerProblems) on inputs built to break it; the
// registry rule's cases are in test/structure-rules.test.js.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { stageRunnerProblems } from "./structure-rules-stages.js";

describe("structure rules: the launch-stage runners, on inputs built to break them", () => {
  it("flags a runner that skips STAGES, a stranger that loads it or a stage file, and a runner's own stage that breaks the contract", () => {
    const registry = "lib/cli/launch/stages/index.js";
    const runners = ["lib/cli/launch/pipeline.js", "lib/cli/commands/next.js"];
    const stages = [{ name: "flags", run: () => undefined }];
    const resolve = { rel: "lib/cli/next/resolve.js", stage: { name: "resolve", run: () => undefined, dryRun: () => undefined } };
    const edges = [
      { from: "lib/cli/launch/pipeline.js", to: registry },
      { from: "lib/cli/commands/next.js", to: registry },
      { from: registry, to: "lib/cli/launch/stages/flags.js" },
      { from: "lib/cli/launch/stages/flags.js", to: "lib/cli/launch/stages/usage-floor.js" },
    ];
    const check = (e, extra = [resolve]) => stageRunnerProblems(e, { stages, registry, runners, extra });
    assert.deepEqual(check(edges), []);
    // next with a copy of the flag checks of its own, and a dry run that skips the registry.
    assert.deepEqual(check([...edges.slice(1), { from: "lib/cli/launch/dry-run.js", to: registry }, { from: "lib/cli/commands/next.js", to: "lib/cli/launch/stages/flags.js" }]), [
      "lib/cli/launch/pipeline.js: does not run STAGES (load lib/cli/launch/stages/index.js)",
      "lib/cli/launch/dry-run.js: loads lib/cli/launch/stages/index.js but is not a stage runner",
      "lib/cli/commands/next.js: loads the stage file lib/cli/launch/stages/flags.js; reach a stage through STAGES",
    ]);
    // next's own stage under a row's name, without a run, and one without a name.
    const broken = [
      { rel: "lib/cli/next/resolve.js", stage: { name: "flags", dryRun: "yes" } },
      { rel: "lib/cli/next/other.js", stage: { run: () => undefined } },
    ];
    assert.deepEqual(check(edges, broken), [
      "lib/cli/next/resolve.js: its stage flags has the name of a row in STAGES",
      "lib/cli/next/resolve.js: its stage's run is missing or not a function",
      "lib/cli/next/resolve.js: its stage's dryRun is not a function",
      "lib/cli/next/other.js: its stage's name is missing or not a string",
    ]);
  });
});
