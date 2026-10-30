import { findBackend, knownBackends } from "./index.js";

/**
 * Every backend's status (each backend's `health.status`, lib/backend/index.js): whether it is ready, not installed,
 * needs a login or can't be reached, with a hint on how to fix it. The setup page (`GET /api/status`, polled) and
 * `doctor` read it. A check may start a process (`claude auth status`, `codex login status`) or ask T3, so each
 * backend's answer is kept STATUS_TTL_MS (`maxAgeMs`) and checks under way are shared: a page polling every few
 * seconds starts one check per backend per TTL, not one per poll. Never throws.
 */

/** How long one backend's answer is kept for the next caller that accepts a kept one. */
export const STATUS_TTL_MS = 30_000;
/** How long one backend's check may take. */
export const STATUS_TIMEOUT_MS = 5_000;

export const BACKEND_STATES = Object.freeze(["ready", "not-installed", "needs-login", "unreachable"]);

/** backend name -> { at, value }: the last finished check. */
const kept = new Map();
/** backend name -> the check under way. */
const running = new Map();

/** One backend's check, shaped and bounded: a missing group, a throw or an odd answer is `unreachable`. */
async function check(backend, timeoutMs) {
  const base = { backend: backend.name, label: backend.name };
  if (!backend.health) return { ...base, state: "unreachable", detail: "it has no status check" };
  let timer;
  try {
    const answer = await Promise.race([
      Promise.resolve().then(() => backend.health.status(null, { timeoutMs })),
      // The check's own timeout is `timeoutMs`; this one only stops a check that ignores it.
      new Promise((resolve) => (timer = setTimeout(() => resolve(null), timeoutMs + 1_000))),
    ]);
    if (!answer || !BACKEND_STATES.includes(answer.state)) return { ...base, state: "unreachable", detail: answer ? "it gave no state" : "the check timed out" };
    const text = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
    const label = text(answer.label, 40) ?? backend.name;
    const hint = text(answer.hint, 200);
    const detail = text(answer.detail, 120);
    return { backend: backend.name, label, state: answer.state, ...(hint ? { hint } : {}), ...(detail ? { detail } : {}) };
  } catch {
    return { ...base, state: "unreachable", detail: "the check failed" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The status of each backend (`deps.backends`: the backend objects; left out, every built-in one), in that order.
 * `maxAgeMs`: an answer kept at most this long is reused (0: check now; checks under way are still shared).
 * @param {{ maxAgeMs?: number, timeoutMs?: number }} [opts]
 * @param {{ backends?: object[], now?: () => number }} [deps]
 * @returns {Promise<{ backend: string, label: string, state: string, hint?: string, detail?: string, checkedAt: string }[]>}
 */
export async function backendStatuses({ maxAgeMs = STATUS_TTL_MS, timeoutMs = STATUS_TIMEOUT_MS } = {}, deps = {}) {
  const now = deps.now ?? Date.now;
  const backends = deps.backends ?? knownBackends().map((name) => findBackend(name));
  return Promise.all(
    backends.map((backend) => {
      const hit = kept.get(backend);
      if (hit && now() - hit.at < maxAgeMs) return hit.value;
      let pending = running.get(backend);
      if (!pending) {
        pending = check(backend, timeoutMs)
          .then((value) => {
            const out = { ...value, checkedAt: new Date(now()).toISOString() };
            kept.set(backend, { at: now(), value: out });
            return out;
          })
          .finally(() => running.delete(backend));
        running.set(backend, pending);
      }
      return pending;
    }),
  );
}
