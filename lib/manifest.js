/**
 * Validate instance/model/options against model-manifest.json and provider caches.
 * Shapes inferred from pingdotgg/t3code apps/server/src/provider/model-manifest.json
 * and packages/contracts ModelSelection.
 */

import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { cachesDir, providerCachePath } from "./paths.js";

function readProviderCache(instanceId) {
  const file = providerCachePath(instanceId);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function listProviderCaches() {
  const dir = cachesDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.replace(/\.json$/, ""));
}

export function resolveInstance(instanceId, manifest, caches = null) {
  const cache = caches?.[instanceId] ?? readProviderCache(instanceId);
  if (!cache) {
    throw new Error(`Unknown provider instance "${instanceId}" (no ~/.t3/caches/${instanceId}.json)`);
  }
  if (cache.instanceId && cache.instanceId !== instanceId) {
    throw new Error(
      `Provider cache ${instanceId}.json instanceId mismatch (expected ${instanceId}, got ${cache.instanceId})`,
    );
  }
  const driver = cache.driver;
  if (!driver) {
    throw new Error(`Provider cache ${instanceId}.json has no driver field`);
  }
  return { instanceId, driver, cache };
}

function findModelEntry(manifest, driver, modelId) {
  const provider = manifest?.providers?.[driver];
  if (!provider?.models) return null;
  const normalized = modelId.trim();
  for (const entry of provider.models) {
    if (entry.slug === normalized) return entry;
    if (Array.isArray(entry.aliases) && entry.aliases.includes(normalized)) return entry;
  }
  return null;
}

function modelInProviderCache(cache, modelId) {
  if (!cache?.models) return false;
  return cache.models.some((m) => m.slug === modelId || m.id === modelId);
}

export function validateModelSelection({ manifest, instanceId, model, effort, caches }) {
  const { driver, cache } = resolveInstance(instanceId, manifest, caches);
  const manifestEntry = findModelEntry(manifest, driver, model);
  const inCache = modelInProviderCache(cache, model);
  if (!manifestEntry && !inCache) {
    throw new Error(`Model "${model}" is not listed for driver "${driver}" (instance ${instanceId})`);
  }
  if (manifestEntry?.status === "broken") {
    throw new Error(`Model "${model}" is marked broken in the model manifest`);
  }

  const options = [];
  if (effort !== undefined && effort !== null && effort !== "") {
    const profileName = manifestEntry?.profile;
    const profile = profileName ? manifest.providers?.[driver]?.profiles?.[profileName] : null;
    const descriptors =
      profile?.capabilities?.optionDescriptors ??
      manifest.providers?.[driver]?.profiles?.[Object.keys(manifest.providers?.[driver]?.profiles ?? {})[0]]
        ?.capabilities?.optionDescriptors ??
      [];
    const effortDesc = descriptors.find((d) => d.id === "effort");
    if (!effortDesc) {
      throw new Error(`Instance ${instanceId} / model ${model} does not support --effort`);
    }
    const allowed = new Set((effortDesc.options ?? []).map((o) => o.id));
    if (!allowed.has(effort)) {
      throw new Error(
        `Invalid effort "${effort}" for ${model}; allowed: ${[...allowed].join(", ")}`,
      );
    }
    options.push({ id: "effort", value: effort });
  }

  return {
    modelSelection: {
      instanceId,
      model: manifestEntry?.slug ?? model,
      ...(options.length > 0 ? { options } : {}),
    },
    driver,
  };
}
