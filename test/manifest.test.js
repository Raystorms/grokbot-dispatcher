import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateModelSelection } from "../lib/manifest.js";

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
