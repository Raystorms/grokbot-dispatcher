import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { cachesDir } from "../paths.js";
import { summarizeProvider } from "../usage/read.js";

/**
 * The `usage` block of a wake: usage left per provider instance, from the same provider caches
 * `grokbot-dispatcher usage` reads (~/.t3/caches/<instanceId>.json). Read asynchronously, bounded by a short
 * timeout and cached briefly, so a wake is never held up by it; a failed read sends the wake with
 * `usage: { error }` instead.
 */

/** How long one read is reused across wakes. */
export const USAGE_CACHE_MS = 30_000;
/** A read slower than this is given up on for the wake (it may still finish and fill the cache). */
export const USAGE_TIMEOUT_MS = 1500;
/** At most this many instances, windows each, and serialized bytes per wake, so the payload stays bounded. */
export const USAGE_MAX_INSTANCES = 16;
export const USAGE_MAX_WINDOWS = 4;
export const USAGE_MAX_BYTES = 4000;
const TEXT_MAX = 60;
const ID_MAX = 120;
/** Top-level fields of the block: never used as a provider key. */
const RESERVED_KEYS = new Set(["at", "self", "error", "more", "__proto__", "constructor", "prototype"]);
const CACHE_FILE_MAX_BYTES = 4_000_000;

/** Payload keys by T3 driver; any other driver that reports limits is keyed by its driver id. */
const PROVIDER_KEYS = { claudeAgent: "claude", codex: "codex" };

export function providerKey(driver) {
  if (typeof driver !== "string" || !driver) return null;
  const key = PROVIDER_KEYS[driver] ?? (driver.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || null);
  return key && !RESERVED_KEYS.has(key) ? key : null;
}

const clip = (v) => (typeof v === "string" && v ? v.slice(0, TEXT_MAX) : null);

function isoUtc(v) {
  if (v == null || v === "") return null;
  const t = typeof v === "number" ? v : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Every provider cache, summarized as `grokbot-dispatcher usage` does. Rejects only when the folder can't be listed. */
export async function readUsageAccounts(deps = {}) {
  const dir = deps.cachesDir ?? cachesDir();
  const list = deps.readdir ?? readdir;
  const read = deps.readFile ?? readFile;
  let names;
  try {
    names = await list(dir);
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  const files = names.filter((n) => typeof n === "string" && n.endsWith(".json")).sort();
  const accounts = await Promise.all(
    files.map(async (name) => {
      try {
        const text = await read(path.join(dir, name), "utf8");
        if (text.length > CACHE_FILE_MAX_BYTES) return null;
        const provider = JSON.parse(text);
        if (!provider || typeof provider !== "object") return null;
        if (!provider.usageLimits && provider.enabled === false) return null;
        return { ...summarizeProvider(provider, name.slice(0, -".json".length)), checkedAt: isoUtc(provider.usageLimits?.checkedAt) };
      } catch {
        return null;
      }
    }),
  );
  return accounts.filter(Boolean);
}

/**
 * The payload block. Only instances whose limits are known are listed; `self` names the thread's own
 * instance and where it is listed (`provider` null when that instance reports no limits). Instances
 * past USAGE_MAX_INSTANCES or USAGE_MAX_BYTES are left out and counted in `more` (the thread's own is
 * always first). A window whose reset time has passed is marked `expired` (its numbers are from
 * before the reset) and left out of `minPercentLeft`.
 * @param {object[]} accounts from readUsageAccounts
 * @param {{ instanceId?: string | null, at?: string, nowMs?: number }} [options]
 */
export function buildUsageBlock(accounts, { instanceId = null, at, nowMs = Date.now() } = {}) {
  const self = typeof instanceId === "string" && instanceId ? instanceId.slice(0, ID_MAX) : null;
  const block = { at: at ?? new Date(nowMs).toISOString() };
  let selfProvider = null;
  let count = 0;
  let more = 0;
  let bytes = Buffer.byteLength(JSON.stringify({ ...block, self: self ? { instanceId: self, provider: "codex" } : null, more: 99 }));
  const listed = (accounts ?? []).filter(
    (a) => a?.limitsAvailable && Array.isArray(a.windows) && a.windows.length && typeof a.instanceId === "string" && a.instanceId && providerKey(a.driver),
  );
  // The thread's own instance first, so the caps never drop it.
  listed.sort((a, b) => (b.instanceId.slice(0, ID_MAX) === self) - (a.instanceId.slice(0, ID_MAX) === self));
  for (const account of listed) {
    const key = providerKey(account.driver);
    const id = account.instanceId.slice(0, ID_MAX);
    if (RESERVED_KEYS.has(id) || block[key]?.[id]) continue;
    const all = account.windows.map((w) => {
      const resetsAt = isoUtc(w?.resetsAt);
      const expired = resetsAt !== null && Date.parse(resetsAt) <= nowMs;
      return {
        id: clip(w?.id),
        label: clip(w?.label),
        kind: clip(w?.kind),
        percentLeft: Number.isFinite(w?.remainingPercent) ? w.remainingPercent : null,
        resetsAt,
        ...(expired ? { expired: true } : {}),
      };
    });
    // Over every window, also those cut from the list.
    const current = all.filter((w) => !w.expired && w.percentLeft !== null).map((w) => w.percentLeft);
    // The tightest windows are the ones a bot gates on: keep those when the list is cut.
    const windows =
      all.length <= USAGE_MAX_WINDOWS
        ? all
        : all
            .map((w, i) => ({ w, i, left: w.expired || w.percentLeft === null ? Infinity : w.percentLeft }))
            .sort((a, b) => a.left - b.left || a.i - b.i)
            .slice(0, USAGE_MAX_WINDOWS)
            .sort((a, b) => a.i - b.i)
            .map((x) => x.w);
    const entry = {
      name: clip(account.displayName),
      ...(account.email ? { email: clip(account.email) } : {}),
      checkedAt: account.checkedAt ?? null,
      minPercentLeft: current.length ? Math.min(...current) : null,
      windows,
    };
    const size = Buffer.byteLength(JSON.stringify({ [key]: { [id]: entry } }));
    if (count >= USAGE_MAX_INSTANCES || bytes + size > USAGE_MAX_BYTES) {
      more++;
      continue;
    }
    bytes += size;
    block[key] ??= {};
    block[key][id] = entry;
    count++;
    if (id === self) selfProvider = key;
  }
  block.self = self ? { instanceId: self, provider: selfProvider } : null;
  if (more) block.more = more;
  return block;
}

/** The thread's provider instance, from the shell thread (or its launch record). */
export function threadInstanceId(shellThread, logged) {
  const id = shellThread?.providerInstanceId ?? shellThread?.modelSelection?.instanceId ?? logged?.instanceId ?? null;
  return typeof id === "string" && id ? id : null;
}

/**
 * A cached, bounded usage reader. `forWake(instanceId)` always resolves (never rejects) within about
 * `timeoutMs`: the usage block, or `{ at, error }` when the read failed or was too slow.
 * @param {{ read?: () => Promise<object[]>, ttlMs?: number, timeoutMs?: number, now?: () => number }} [deps]
 */
export function createUsageReader(deps = {}) {
  const read = deps.read ?? (() => readUsageAccounts());
  const ttlMs = deps.ttlMs ?? USAGE_CACHE_MS;
  const timeoutMs = deps.timeoutMs ?? USAGE_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  /** { accounts, at, readAtMs } of the last good read */
  let cached = null;
  /** the read in progress (shared by every wake that asks meanwhile) and when it started */
  let inflight = null;
  let inflightSinceMs = 0;

  function load() {
    if (cached && now() - cached.readAtMs < ttlMs) return Promise.resolve(cached);
    // A read still going after the cache window is taken as hung: start a fresh one rather than
    // share it forever (its late result, if any, is dropped).
    if (inflight && now() - inflightSinceMs < Math.max(ttlMs, timeoutMs)) return inflight;
    const p = Promise.resolve()
      .then(read)
      .then((accounts) => {
        if (!Array.isArray(accounts)) throw new Error("bad usage read");
        if (inflight !== p) return cached ?? Promise.reject(new Error("superseded usage read"));
        const t = now();
        cached = { accounts, at: new Date(t).toISOString(), readAtMs: t };
        return cached;
      })
      .finally(() => {
        if (inflight === p) inflight = null;
      });
    inflight = p;
    inflightSinceMs = now();
    return p;
  }

  async function forWake(instanceId = null) {
    let timer;
    // Not unref'd: the timeout must fire even when a hung read leaves nothing else in the loop. It is
    // cleared in `finally`, so it never outlives the wake.
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      const got = await Promise.race([load(), timeout]);
      if (got === "timeout") return { at: new Date(now()).toISOString(), error: "timeout" };
      return buildUsageBlock(got.accounts, { instanceId, at: got.at, nowMs: now() });
    } catch {
      return { at: new Date(now()).toISOString(), error: "unavailable" };
    } finally {
      clearTimeout(timer);
    }
  }

  return { forWake };
}
