import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  instanceRuntimeModes,
  reasoningDescriptor,
  validateModelSelection,
  unwrapModelManifest,
  optionDescriptorsForModel,
} from "../lib/backend/t3/manifest.js";
import { buildLaunchPayload, fitRuntimeMode } from "../lib/backend/t3/launch.js";
import { CODEX_FAST_CACHE } from "./fixtures.js";

const manifest = {
  providers: {
    claudeAgent: {
      profiles: {
        "sonnet-5": {
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                options: [{ id: "low" }, { id: "high" }],
              },
            ],
          },
        },
      },
      models: [
        {
          slug: "claude-sonnet-5-5",
          status: "current",
          profile: "sonnet-5",
        },
      ],
    },
  },
};

const caches = {
  claudeAgent: {
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    models: [{ slug: "claude-sonnet-5-5" }],
  },
};

/** Shape from real ~/.t3/userdata/model-manifest.json */
const wrappedManifestOnDisk = {
  fetchedAtMs: 1_700_000_000_000,
  manifest: {
    providers: {
      claudeAgent: {
        profiles: {},
        models: [{ slug: "claude-opus-5-5", status: "current", profile: "opus-5" }],
      },
    },
  },
};

/** Shape from ~/.t3/caches/claudeAgent_work.json (abbreviated) */
const claudeAgentWorkCache = {
  instanceId: "claudeAgent_work",
  driver: "claudeAgent",
  models: [
    {
      slug: "claude-opus-5-5",
      id: "claude-opus-5-5",
      aliases: ["claude-opus-5-5"],
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            options: [
              { id: "low" },
              { id: "medium" },
              { id: "high" },
              { id: "xhigh" },
              { id: "max" },
              { id: "ultracode" },
              { id: "ultrathink" },
            ],
          },
        ],
      },
    },
  ],
};

describe("validateModelSelection", () => {
  it("builds a Fast launch with the catalog's tier id alongside reasoning effort", () => {
    const args = { instanceId: "codex", model: "m1", effort: "high", caches: { codex: CODEX_FAST_CACHE } };
    const launch = (fast) => buildLaunchPayload({ runtimeMode: "auto", modelSelection: validateModelSelection({ ...args, fast }).modelSelection });
    assert.deepEqual(launch().modelSelection, { instanceId: "codex", model: "m1", options: [{ id: "reasoningEffort", value: "high" }] });
    assert.deepEqual(launch(false).modelSelection.options.at(-1), { id: "serviceTier", value: "default" });
    assert.deepEqual(launch(true).modelSelection.options, [
      { id: "reasoningEffort", value: "high" }, { id: "serviceTier", value: "priority" },
    ]);
    assert.throws(() => validateModelSelection({ ...args, effort: "fast" }), /Invalid effort/);
  });

  it("refuses Fast without a supported model and connection", () => {
    for (const [model, cache, error] of [
      ["m2", CODEX_FAST_CACHE, /does not offer the Fast service tier/],
      ["m1", { ...CODEX_FAST_CACHE, driver: "claudeAgent" }, /does not offer Fast mode/],
      ["m1", { ...CODEX_FAST_CACHE, auth: { subscriptionSharing: true } }, /managed\/shared Codex account/],
    ]) {
      assert.throws(
        () => validateModelSelection({ instanceId: "codex", model, fast: true, caches: { codex: cache } }),
        (err) => error.test(err.message) && /Drop --fast/.test(err.hint),
      );
    }
  });
  it("accepts known model and effort", () => {
    const r = validateModelSelection({
      manifest,
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
      effort: "high",
      caches,
    });
    assert.deepEqual(r.modelSelection.options, [{ id: "effort", value: "high" }]);
  });

  it("accepts effort from provider cache when manifest is wrapped and profile empty", () => {
    const r = validateModelSelection({
      manifest: wrappedManifestOnDisk,
      instanceId: "claudeAgent_work",
      model: "claude-opus-5-5",
      effort: "high",
      caches: { claudeAgent_work: claudeAgentWorkCache },
    });
    assert.deepEqual(r.modelSelection.options, [{ id: "effort", value: "high" }]);
    assert.equal(r.modelSelection.instanceId, "claudeAgent_work");
  });

  it("unwrapModelManifest returns nested manifest", () => {
    assert.equal(unwrapModelManifest(wrappedManifestOnDisk).providers.claudeAgent.models.length, 1);
  });

  it("prefers cache optionDescriptors over manifest profile", () => {
    const descriptors = optionDescriptorsForModel({
      cacheModel: claudeAgentWorkCache.models[0],
      manifest: manifest,
      driver: "claudeAgent",
      manifestEntry: { profile: "sonnet-5" },
    });
    assert.equal(descriptors.find((d) => d.id === "effort").options.length, 7);
  });

  it("passes effort through with warning when no descriptors exist", () => {
    const r = validateModelSelection({
      manifest: { providers: { claudeAgent: { models: [{ slug: "mystery" }], profiles: {} } } },
      instanceId: "claudeAgent",
      model: "mystery",
      effort: "high",
      caches: {
        claudeAgent: {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          models: [{ slug: "mystery", id: "mystery" }],
        },
      },
    });
    assert.deepEqual(r.modelSelection.options, [{ id: "effort", value: "high" }]);
    assert.match(r.warnings[0], /passing effort through/);
  });

  it("rejects unknown model", () => {
    assert.throws(
      () =>
        validateModelSelection({
          manifest,
          instanceId: "claudeAgent",
          model: "not-a-model",
          caches,
        }),
      /not listed/,
    );
  });

  it("rejects invalid effort", () => {
    assert.throws(
      () =>
        validateModelSelection({
          manifest,
          instanceId: "claudeAgent",
          model: "claude-sonnet-5-5",
          effort: "ultra",
          caches,
        }),
      /Invalid effort/,
    );
  });
});

/** An Antigravity instance's provider cache, as T3 keeps it (test/fixtures/t3-caches/). */
const antigravityCache = JSON.parse(readFileSync(new URL("./fixtures/t3-caches/antigravity.json", import.meta.url), "utf8"));
const antigravity = (model, effort) =>
  validateModelSelection({ manifest: { providers: {} }, instanceId: "antigravity", model, effort, caches: { antigravity: antigravityCache } });

describe("--effort on a model whose reasoning option has its own id (Antigravity's thought_level)", () => {
  it("is sent under that option's id, checked against its values", () => {
    assert.deepEqual(antigravity("claude-opus-5-5", "medium").modelSelection.options, [{ id: "thought_level", value: "medium" }]);
    assert.deepEqual(antigravity("gemini-4-neon", "high").modelSelection.options, [{ id: "thought_level", value: "high" }]);
    assert.deepEqual(antigravity("gemini-4-neon", "xhigh").modelSelection.options, [{ id: "thought_level", value: "xhigh" }]);
  });

  it("a value the model's option doesn't list is refused with the allowed values", () => {
    assert.throws(() => antigravity("claude-opus-5-5", "xhigh"), /Invalid effort "xhigh" for claude-opus-5-5; allowed: low, medium, high$/);
  });

  it("no effort: no options sent", () => {
    assert.equal(antigravity("claude-opus-5-5").modelSelection.options, undefined);
  });

  it("a model whose option is named reasoningEffort (T3's codex) takes --effort under that id", () => {
    const r = validateModelSelection({
      manifest: { providers: {} },
      instanceId: "codex",
      model: "gpt-6-luna",
      effort: "high",
      caches: {
        codex: {
          instanceId: "codex",
          driver: "codex",
          models: [{ slug: "gpt-6-luna", capabilities: { optionDescriptors: [{ id: "reasoningEffort", type: "select", options: [{ id: "low" }, { id: "high" }] }] } }],
        },
      },
    });
    assert.deepEqual(r.modelSelection.options, [{ id: "reasoningEffort", value: "high" }]);
  });

  it("a model with no reasoning option at all still refuses --effort", () => {
    const caches = { kiro: { instanceId: "kiro", driver: "kiro", models: [{ slug: "k1", capabilities: { optionDescriptors: [{ id: "fastMode", type: "boolean" }] } }] } };
    assert.throws(
      () => validateModelSelection({ manifest: { providers: {} }, instanceId: "kiro", model: "k1", effort: "high", caches }),
      /does not support --effort/,
    );
  });

  it("reasoningDescriptor prefers the option marked as reasoning, else effort, else reasoningEffort", () => {
    assert.equal(reasoningDescriptor([{ id: "effort" }, { id: "thought_level", type: "select", role: "reasoning" }]).id, "thought_level");
    assert.equal(reasoningDescriptor([{ id: "reasoningEffort" }, { id: "effort" }]).id, "effort");
    assert.equal(reasoningDescriptor([{ id: "thinking", type: "boolean" }]), null);
  });
});

describe("the runtime mode a T3 launch sends (Antigravity offers no auto)", () => {
  it("full access, the default, goes to T3 as full-access, never narrowed", () => {
    const offered = instanceRuntimeModes("antigravity", { antigravity: antigravityCache });
    assert.deepEqual(offered, ["approval-required", "auto-accept-edits", "full-access"]);
    const fitted = fitRuntimeMode("full-access", offered, "antigravity");
    assert.equal(fitted.warning, undefined);
    const payload = buildLaunchPayload({
      projectId: "proj_1",
      title: "t",
      modelSelection: antigravity("claude-opus-5-5", "medium").modelSelection,
      runtimeMode: fitted.runtimeMode,
      workspaceStrategy: { type: "root" },
      promptText: "go",
    });
    assert.equal(payload.runtimeMode, "full-access");
    assert.deepEqual(payload.modelSelection.options, [{ id: "thought_level", value: "medium" }]);
  });

  it("an instance whose cache lists no modes takes every mode", () => {
    assert.equal(instanceRuntimeModes("claudeAgent", { claudeAgent: { instanceId: "claudeAgent", driver: "claudeAgent" } }), null);
  });
});
