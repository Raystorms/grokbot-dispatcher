import { isFullThreadId } from "./t3/id.js";
import { ownsThreadId } from "./claude/id.js";
import { isThreadId } from "./codex/id.js";

/**
 * The built-in backends, each as a light descriptor: what the contract (index.js) needs before the backend's code is
 * loaded — its name, the capability groups it supports and `threads.owns` (from a small id leaf in its folder) — and
 * `load()`, which imports its backend.js. A command loads only the backend it uses (docs/standards.md); `doctor` and
 * `sync`, which ask every backend, load each. A new backend: a folder next to t3/ and its descriptor here (the backends
 * test holds each descriptor to its backend).
 */
export const BUILTIN_BACKENDS = [
  {
    name: "t3",
    groups: ["auth", "health", "projects", "threads", "progress", "context", "turns", "messages", "requests", "control", "models", "organize", "snooze", "limits", "usage", "instances", "runs", "worktrees", "events"],
    owns: isFullThreadId,
    load: () => import("./t3/backend.js").then((m) => m.t3Backend),
  },
  {
    name: "claude",
    groups: ["auth", "health", "threads", "context", "turns", "messages", "control", "models", "organize", "runs", "worktrees", "events"],
    owns: ownsThreadId,
    load: () => import("./claude/backend.js").then((m) => m.claudeBackend),
  },
  {
    name: "codex",
    groups: ["auth", "health", "threads", "turns", "messages", "requests", "control", "handoff", "models", "organize", "usage", "runs", "worktrees", "events"],
    owns: isThreadId,
    load: () => import("./codex/backend.js").then((m) => m.codexBackend),
  },
];

/**
 * The methods whose callers take the answer at once rather than await it (the watcher's lanes, `notify --dry-run`'s
 * wake): before its backend is loaded, one of these can't answer, so it throws rather than return a promise in place
 * of the answer. The watcher loads every backend before it starts (`watch --run`); `notify` connects first.
 */
const ANSWERS_AT_ONCE = new Set(["usage.wakeReader", "events.stream", "events.messageIds", "events.deliveryFor", "events.pendingWork", "runs.ordinal"]);

/**
 * A contract-shaped backend for a descriptor, loading the real one on first use: each method of a supported group
 * awaits `load()` once, then calls the real method (once loaded, straight through, as the real backend would answer);
 * `threads.owns` answers from the descriptor. `assertBackend` (the contract's shape) and the descriptor's name and
 * groups are checked on the loaded backend; a backend that fails to load or to pass them fails each use the same way.
 * @returns {{ backend: object, load: () => Promise<object> }}
 */
export function lazyBackend({ name, groups, owns, load }, capabilities, assertBackend) {
  let loaded = null;
  let loading = null;
  const check = (real) => {
    assertBackend(real);
    const has = Object.keys(capabilities).filter((group) => real[group] !== undefined);
    if (real.name !== name || has.join() !== groups.join()) throw new Error(`Backend "${name}" doesn't match its descriptor in lib/backend/builtins.js`);
    return real;
  };
  const loadOnce = () => (loading ??= load().then((real) => (loaded = check(real))));
  const method = (group, m) => {
    if (group === "threads" && m === "owns") return (_session, id) => owns(id);
    const atOnce = ANSWERS_AT_ONCE.has(`${group}.${m}`);
    return (...args) => {
      if (loaded) return loaded[group][m](...args);
      if (atOnce) throw new Error(`The ${name} backend is not loaded yet, and ${group}.${m} answers at once: load it first (loadBackends)`);
      return loadOnce().then((real) => real[group][m](...args));
    };
  };
  const backend = { name, connect: (...args) => (loaded ? loaded.connect(...args) : loadOnce().then((real) => real.connect(...args))) };
  for (const group of groups) backend[group] = Object.fromEntries(capabilities[group].map((m) => [m, method(group, m)]));
  return { backend, load: loadOnce };
}
