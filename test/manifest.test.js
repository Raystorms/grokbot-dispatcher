import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  validateModelSelection,
  unwrapModelManifest,
  optionDescriptorsForModel,
} from "../lib/manifest.js";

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

/** Shape from real ~/.t3/caches/claudeAgent_secondary.json (abbreviated) */
const claudeAgentSecondaryCache = {
  instanceId: "claudeAgent_secondary",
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
      instanceId: "claudeAgent_secondary",
      model: "claude-opus-5-5",
      effort: "high",
      caches: { claudeAgent_secondary: claudeAgentSecondaryCache },
    });
    assert.deepEqual(r.modelSelection.options, [{ id: "effort", value: "high" }]);
    assert.equal(r.modelSelection.instanceId, "claudeAgent_secondary");
  });

  it("unwrapModelManifest returns nested manifest", () => {
    assert.equal(unwrapModelManifest(wrappedManifestOnDisk).providers.claudeAgent.models.length, 1);
  });

  it("prefers cache optionDescriptors over manifest profile", () => {
    const descriptors = optionDescriptorsForModel({
      cacheModel: claudeAgentSecondaryCache.models[0],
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
