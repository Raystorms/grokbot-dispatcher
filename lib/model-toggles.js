/** An omitted toggle leaves T3's selection alone. Explicit false must survive holds, retries and batch defaults. */
export const MODEL_TOGGLES = ["fast", "ultracode"];

export function modelToggles(flags) {
  const toggles = {};
  for (const key of MODEL_TOGGLES) {
    if (typeof flags[key] === "boolean") toggles[key] = flags[key];
  }
  return toggles;
}

export const firstToggle = (flags) => MODEL_TOGGLES.find((key) => typeof flags[key] === "boolean");
export const toggleName = (key, enabled) => enabled ? key : `no-${key}`;

/** Stable order for digests, including the original bare --fast digest. */
export function toggleNames(flags) {
  return Object.entries(modelToggles(flags)).map(([key, enabled]) => toggleName(key, enabled));
}
