/**
 * Validate instance/model/options against model-manifest.json and provider caches.
 * Shapes inferred from pingdotgg/t3code apps/server/src/provider/model-manifest.json
 * and packages/contracts ModelSelection.
 */

import { readJsonSafe } from "../../json-store.js";
import { providerCachePath } from "../../paths.js";
import { firstToggle, modelToggles, toggleName } from "../../model-toggles.js";
import { toggleError } from "../errors.js";

function readProviderCache(instanceId) {
  return readJsonSafe(providerCachePath(instanceId));
}


/** T3 stores `{ fetchedAtMs, manifest: { providers: ... } }` on disk. */
export function unwrapModelManifest(raw) {
  if (raw && typeof raw === "object" && raw.manifest && typeof raw.manifest === "object") {
    return raw.manifest;
  }
  return raw;
}

function taggedError(message, check, fix) {
  return Object.assign(new Error(message), { check, fix });
}

function resolveInstance(instanceId, caches = null) {
  const cache = caches?.[instanceId] ?? readProviderCache(instanceId);
  if (!cache) {
    throw taggedError(
      `Unknown provider instance "${instanceId}" (no ~/.t3/caches/${instanceId}.json)`,
      "instance",
      `Pass a valid --instance <id> matching a provider cache in ~/.t3/caches/.`,
    );
  }
  if (cache.instanceId && cache.instanceId !== instanceId) {
    throw taggedError(
      `Provider cache ${instanceId}.json instanceId mismatch (expected ${instanceId}, got ${cache.instanceId})`,
      "instance",
      `Pass --instance ${cache.instanceId} or refresh T3 Code's provider cache.`,
    );
  }
  const driver = cache.driver;
  if (!driver) {
    throw taggedError(
      `Provider cache ${instanceId}.json has no driver field`,
      "instance",
      `Refresh T3 Code's provider cache for "${instanceId}" or pick another --instance.`,
    );
  }
  return { instanceId, driver, cache };
}

/**
 * The runtime modes a provider instance offers (`supportedRuntimeModes` in its cache), or null when it lists none,
 * which T3 takes as every mode.
 */
export function instanceRuntimeModes(instanceId, caches = null) {
  const cache = caches?.[instanceId] ?? readProviderCache(instanceId);
  const modes = cache?.supportedRuntimeModes;
  return Array.isArray(modes) && modes.length > 0 ? modes : null;
}

function findModelEntry(manifest, driver, modelId) {
  const root = unwrapModelManifest(manifest);
  const provider = root?.providers?.[driver];
  if (!provider?.models) return null;
  const normalized = modelId.trim();
  for (const entry of provider.models) {
    if (entry.slug === normalized) return entry;
    if (Array.isArray(entry.aliases) && entry.aliases.includes(normalized)) return entry;
  }
  return null;
}

function findModelInProviderCache(cache, modelId) {
  if (!cache?.models) return null;
  const normalized = modelId.trim();
  for (const entry of cache.models) {
    if (entry.slug === normalized || entry.id === normalized) return entry;
    if (Array.isArray(entry.aliases) && entry.aliases.includes(normalized)) return entry;
  }
  return null;
}

/**
 * Option descriptors for a model: provider cache model first, then manifest profile.
 * Returns null when neither source lists descriptors (caller may pass options through).
 */
export function optionDescriptorsForModel({ cacheModel, manifest, driver, manifestEntry }) {
  const fromCache = cacheModel?.capabilities?.optionDescriptors;
  if (Array.isArray(fromCache) && fromCache.length > 0) {
    return fromCache;
  }
  const root = unwrapModelManifest(manifest);
  const profileName = manifestEntry?.profile;
  const profile = profileName ? root?.providers?.[driver]?.profiles?.[profileName] : null;
  const fromProfile = profile?.capabilities?.optionDescriptors;
  if (Array.isArray(fromProfile) && fromProfile.length > 0) {
    return fromProfile;
  }
  if (Array.isArray(fromCache) || Array.isArray(fromProfile)) {
    return [];
  }
  return null;
}

/** The ids a model's effort option has when no option is marked as its reasoning level. */
const EFFORT_OPTION_IDS = ["effort", "reasoningEffort"];

/**
 * The option `--effort` sets on a model: the select its provider marks as the reasoning level (`role: "reasoning"`,
 * as Antigravity's `thought_level`), else the one named `effort` or `reasoningEffort`. Null when it has none.
 */
export function reasoningDescriptor(descriptors) {
  const marked = descriptors.find((d) => d?.role === "reasoning" && (d.type === undefined || d.type === "select"));
  if (marked) return marked;
  for (const id of EFFORT_OPTION_IDS) {
    const found = descriptors.find((d) => d?.id === id);
    if (found) return found;
  }
  return null;
}

function fastTier({ options: tiers = [] }, enabled) {
  const fast = tiers.find((t) => t.label?.toLowerCase() === "fast") ?? tiers.find((t) => t.id === "fast" || t.id === "priority");
  if (!fast || (!enabled && !tiers.some((t) => t.id === "default"))) return null;
  return { id: "serviceTier", value: enabled ? fast.id : "default" };
}

function booleanOption(descriptors, id, value) {
  return descriptors.some((d) => d.id === id && d.type === "boolean") ? { id, value } : null;
}

/** Only the instance catalog reflects account restrictions and T3's conversion of old Claude effort profiles. */
function toggleOptions({ instanceId, driver, cache }, model, cacheModel, flags) {
  const descriptors = cacheModel?.capabilities?.optionDescriptors ?? [];
  return Object.entries(modelToggles(flags)).map(([key, enabled]) => {
    const name = toggleName(key, enabled);
    const fast = key === "fast";
    const tier = fast && descriptors.find((d) => d.id === "serviceTier" && d.type === "select");
    if (fast && driver === "codex" && cache.auth?.subscriptionSharing === true) {
      throw toggleError(key, `--${name} is unavailable on the managed/shared Codex account for instance "${instanceId}"`,
        `Drop --${name} or use a T3 Codex instance backed by an existing Codex CLI login that offers Fast.`);
    }
    const option = tier ? fastTier(tier, enabled) : booleanOption(descriptors, fast ? "fastMode" : key, enabled);
    if (option) return option;
    const feature = tier || (fast && driver === "codex") ? "the Fast service tier" : fast ? "Fast mode" : "Ultracode";
    throw toggleError(key, `Model "${model}" does not offer ${feature} on instance "${instanceId}" (${driver}) for --${name}`,
      `Drop --${name} or pick a model and account whose T3 catalog offers ${feature}.`);
  });
}

/** T3 also accepts legacy option records. Always write the current array shape. */
function selectionOptions({ options } = {}) {
  if (Array.isArray(options)) return options;
  const result = [];
  for (const [key, raw] of Object.entries(options ?? {})) {
    const id = key.trim();
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (id && (typeof value === "boolean" || (typeof value === "string" && value))) result.push({ id, value });
  }
  return result;
}

/** Replace just the requested options. Plain sends leave modelSelection out of message.dispatch entirely. */
export function selectionForFollowUp(selection, flags, caches) {
  const key = firstToggle(flags);
  if (!key) return undefined;
  const name = toggleName(key, flags[key]);
  if (!selection?.instanceId || !selection?.model) {
    throw toggleError(key, `Could not read the thread's current model selection for --${name}`, `Check the thread in T3 Code or retry without --${name}.`);
  }
  const instance = resolveInstance(selection.instanceId, caches);
  const cacheModel = findModelInProviderCache(instance.cache, selection.model);
  const changes = toggleOptions(instance, selection.model, cacheModel, flags);
  const replaced = new Set(changes.map(({ id }) => id));
  if (replaced.has("serviceTier")) replaced.add("fastMode"); // legacy Codex fallback
  const options = selectionOptions(selection).filter(({ id }) => !replaced.has(id));
  return { ...selection, options: [...options, ...changes] };
}

/** Explicit settings in a live T3 selection. Leave absent or unrecognized tiers out. */
export function selectedToggles(selection) {
  const options = selectionOptions(selection ?? {});
  const value = (id) => options.find((o) => o.id === id)?.value;
  const tier = value("serviceTier");
  const fast = tier === "default" ? false : tier === "priority" || tier === "fast" ? true : value("fastMode");
  const ultracode = value("ultracode") ?? (value("effort") === "ultracode" ? true : undefined);
  return {
    ...(typeof fast === "boolean" ? { fast } : {}),
    ...(typeof ultracode === "boolean" ? { ultracode } : {}),
  };
}

export function validateModelSelection({ manifest, instanceId, model, effort, fast, ultracode, caches }) {
  const manifestRoot = unwrapModelManifest(manifest);
  const instance = resolveInstance(instanceId, caches);
  const { driver, cache } = instance;
  const manifestEntry = findModelEntry(manifestRoot, driver, model);
  const cacheModel = findModelInProviderCache(cache, model);
  const inCache = cacheModel != null;
  if (!manifestEntry && !inCache) {
    const known = (cache?.models ?? []).map((m) => m?.slug ?? m?.id).filter(Boolean).slice(0, 8);
    throw taggedError(
      `Model "${model}" is not listed for driver "${driver}" (instance ${instanceId})`,
      "model",
      known.length
        ? `Pick a model listed for ${instanceId}, e.g. ${known.join(", ")}.`
        : `Pick a model listed for instance "${instanceId}" (driver "${driver}").`,
    );
  }
  if (manifestEntry?.status === "broken") {
    throw taggedError(
      `Model "${model}" is marked broken in the model manifest`,
      "model",
      `Pick another --model for instance "${instanceId}".`,
    );
  }

  const warnings = [];
  const options = [];
  const hasEffort = effort !== undefined && effort !== null && effort !== "";
  if (hasEffort) {
    const descriptors = optionDescriptorsForModel({ cacheModel, manifest: manifestRoot, driver, manifestEntry });
    if (descriptors === null) {
      warnings.push(
        `Could not verify --effort for instance ${instanceId} / model ${model} (no optionDescriptors in cache or manifest); passing effort through.`,
      );
      options.push({ id: "effort", value: effort });
    } else {
      const effortDesc = reasoningDescriptor(descriptors);
      if (!effortDesc) {
        throw taggedError(
          `Instance ${instanceId} / model ${model} does not support --effort`,
          "effort",
          `Drop --effort (model "${model}" does not support reasoning effort), or pick a model that supports it.`,
        );
      }
      const allowed = new Set((effortDesc.options ?? []).map((o) => o.id));
      if (!allowed.has(effort)) {
        const list = [...allowed];
        throw taggedError(
          `Invalid effort "${effort}" for ${model}; allowed: ${list.join(", ")}`,
          "effort",
          list.length
            ? `Pass one of --effort ${list.join(" | ")} (or drop --effort).`
            : `Drop --effort (model "${model}" lists no effort values).`,
        );
      }
      // Under the option's own id: T3 hands it to the provider as that option (an ACP agent's `thought_level`).
      options.push({ id: effortDesc.id, value: effort });
    }
  }
  options.push(...toggleOptions(instance, model, cacheModel, { fast, ultracode }));

  return {
    modelSelection: {
      instanceId,
      model: cacheModel?.slug ?? manifestEntry?.slug ?? model,
      ...(options.length > 0 ? { options } : {}),
    },
    driver,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
