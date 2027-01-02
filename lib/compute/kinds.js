/**
 * The kinds of heavy job the compute queue knows, and what one of each typically takes. A kind is a row here; a device
 * adds its own or changes these numbers in `settings.json` (`compute.kinds`), and a job can say its own (`--cpu`, …).
 *
 * Each row: `cpu` and `gpu` in percent of the machine, `ramGb`, `minutes` (used until the queue has measured the
 * job itself), `locks` (names in LOCKS it holds while it runs), `diskGb` free where it writes before it may start, and
 * `exclusive` (the machine to itself).
 */
export const KINDS = Object.freeze({
  // One editor per device: batchmode tests, imports and captures share the lock with player builds.
  unity: { cpu: 50, ramGb: 8, gpu: 25, minutes: 15, locks: ["unity-editor"], diskGb: 10 },
  "unity-build": { cpu: 75, ramGb: 12, gpu: 25, minutes: 40, locks: ["unity-editor"], diskGb: 20 },
  render: { cpu: 25, ramGb: 6, gpu: 100, minutes: 20, locks: [], diskGb: 5 },
  gpu: { cpu: 25, ramGb: 6, gpu: 100, minutes: 20, locks: [], diskGb: 0 },
  docker: { cpu: 50, ramGb: 6, gpu: 0, minutes: 15, locks: ["docker"], diskGb: 10 },
  build: { cpu: 75, ramGb: 4, gpu: 0, minutes: 10, locks: [], diskGb: 5 },
  tests: { cpu: 50, ramGb: 4, gpu: 0, minutes: 10, locks: [], diskGb: 0 },
  install: { cpu: 25, ramGb: 2, gpu: 0, minutes: 3, locks: ["install"], diskGb: 3 },
  benchmark: { cpu: 100, ramGb: 4, gpu: 0, minutes: 10, locks: [], diskGb: 0, exclusive: true },
  other: { cpu: 25, ramGb: 2, gpu: 0, minutes: 10, locks: [], diskGb: 0 },
});

/**
 * Things a device has only so many of: how many jobs may hold one at once (`compute.limits` changes it), and the
 * programs that use it up when they run outside the queue (`outside`: executable names without `.exe`).
 */
export const LOCKS = Object.freeze({
  "unity-editor": { limit: 1, outside: ["Unity"] },
  docker: { limit: 1, outside: [] },
  install: { limit: 2, outside: [] },
});

/** What a job on a cold Unity project (no imported Library, so everything is imported first) takes until one was measured. */
export const COLD_UNITY_MINUTES = 45;

const isMap = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const numberIn = (value, lo, hi) => (typeof value === "number" && Number.isFinite(value) && value >= lo && value <= hi ? value : undefined);

/** The usable fields of one kind as a settings file or a flag gives them; anything else is left out. */
export function kindFields(raw) {
  if (!isMap(raw)) return {};
  const out = {
    cpu: numberIn(raw.cpu, 0, 100),
    gpu: numberIn(raw.gpu, 0, 100),
    ramGb: numberIn(raw.ramGb, 0, 4096),
    minutes: numberIn(raw.minutes, 0.01, 24 * 60),
    diskGb: numberIn(raw.diskGb, 0, 100_000),
    locks: Array.isArray(raw.locks) && raw.locks.every((l) => typeof l === "string" && l) ? [...raw.locks] : undefined,
    exclusive: typeof raw.exclusive === "boolean" ? raw.exclusive : undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

/** Every kind on this device: the built-in rows with the device's own over them (a new name starts from `other`). */
export function kindsFor(settings = {}) {
  const own = isMap(settings.kinds) ? settings.kinds : {};
  const out = Object.fromEntries(Object.entries(KINDS).map(([id, row]) => [id, { exclusive: false, ...row }]));
  for (const [id, raw] of Object.entries(own)) {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(id)) continue;
    out[id] = { ...(Object.hasOwn(out, id) ? out[id] : out.other), ...kindFields(raw) };
  }
  return out;
}

/** How the queue behaves unless `settings.json`'s `compute` says otherwise. */
const DEFAULTS = Object.freeze({
  /** A job expected to take at most this long is short. */
  shortMinutes: 5,
  /** A long job waits while the machine's CPU or memory is at or over this (a GPU job: the GPU). */
  busyPercent: 85,
  /** What the long jobs running together may take of the CPU, so a short one always finds room. */
  longCpuPercent: 75,
  /** Short jobs that may run beside long ones however much CPU those take. */
  shortLane: 2,
  /** Free memory under this is short: the running job furthest over its need is then stopped. 0: none is. */
  memoryReservePercent: 10,
});

/** While the owner uses the machine: idle this long counts as away, a GPU job waits at most `holdMinutes`, long jobs share `longCpuPercent`. */
const OWNER_DEFAULTS = Object.freeze({ idleMinutes: 5, holdMinutes: 30, longCpuPercent: 50 });

/**
 * The queue's settings on this device from `settings.json`'s `compute`, every value checked. `owner: false` turns the
 * back-off for the owner off; `watchMachine: false` counts only the queue's own jobs, whatever else the machine is doing;
 * `enabled: false` turns the queue off (every job starts at once).
 */
export function queueConfig(settings = {}) {
  const raw = isMap(settings) ? settings : {};
  const pick = (from, name, lo, hi, fallback) => numberIn(from?.[name], lo, hi) ?? fallback;
  const limits = Object.fromEntries(Object.entries(LOCKS).map(([name, l]) => [name, l.limit]));
  for (const [name, n] of Object.entries(isMap(raw.limits) ? raw.limits : {})) if (Number.isInteger(n) && n >= 1) limits[name] = n;
  const owner = raw.owner === false ? null : isMap(raw.owner) ? raw.owner : {};
  return {
    enabled: raw.enabled !== false,
    watchMachine: raw.watchMachine !== false,
    shortMs: pick(raw, "shortMinutes", 0.01, 240, DEFAULTS.shortMinutes) * 60_000,
    busyPercent: pick(raw, "busyPercent", 1, 100, DEFAULTS.busyPercent),
    longCpuPercent: pick(raw, "longCpuPercent", 1, 100, DEFAULTS.longCpuPercent),
    memoryReservePercent: pick(raw, "memoryReservePercent", 0, 50, DEFAULTS.memoryReservePercent),
    shortLane: Number.isInteger(raw.shortLane) && raw.shortLane >= 1 ? raw.shortLane : DEFAULTS.shortLane,
    limits,
    owner: owner && {
      idleMs: pick(owner, "idleMinutes", 0.1, 240, OWNER_DEFAULTS.idleMinutes) * 60_000,
      holdMs: pick(owner, "holdMinutes", 0, 24 * 60, OWNER_DEFAULTS.holdMinutes) * 60_000,
      longCpuPercent: pick(owner, "longCpuPercent", 1, 100, OWNER_DEFAULTS.longCpuPercent),
    },
  };
}
