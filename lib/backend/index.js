import { t3Backend } from "./t3/backend.js";
import { envName, envValue } from "../env.js";

/**
 * Worker-side backends: what runs the threads the bots drive. The commands (lib/cli/commands/) and the
 * watcher (lib/watcher/runtime.js) reach the worker side only through a worker (`openWorker`): the selected
 * backend bound to one bot's session. `t3` (T3 Code) is the only backend.
 *
 * Contract (`CAPABILITIES` below lists the groups; lib/backend/t3/backend.js is the reference backend): a backend is an object with
 *   name                        lower-case id (`GROKBOT_DISPATCHER_BACKEND` selects it; left out: `t3`)
 *   connect({ bot })            -> Promise<credentials>; the bot's session (t3: the shared API key). Called once per
 *                               worker, where a command used to read the token, and again after reset()
 *   <group>: { <method>(session, ...args) }  for each capability group it supports, every method of it
 * A group a backend leaves out is unsupported: each of its methods throws an
 * UnsupportedCapabilityError (code "unsupported-capability") when called. A group is all or nothing.
 *
 * Results use the CLI's JSON field names (what a command prints), so a command passes them through;
 * the backend translates from its own shapes. Ids are the backend's own, opaque to the commands.
 * Exceptions: `threads.snapshot` is the backend's raw thread, and `events` speaks the T3 shell and
 * thread-projection model the wake engine (lib/watcher/core/) is written against.
 */
export const CAPABILITIES = Object.freeze({
  /**
   * ensure() -> `auth` output: a usable session (t3: reuse, adopt or mint the shared API key), with
   * `expiresAt` (ISO or null). renew({ force }) -> { renewed, expiresAt, renewAt, lastRenewAt, warnings? }:
   * replace the session's credentials when they expire soon (`renewAt` on), or now with `force`; the
   * watcher calls it hourly. A renewal that leaves no working credentials throws code `auth-renew-failed`.
   * A backend whose methods find their credentials refused throws code `auth-required` (after renewing
   * them once itself, if it can: `auth-renew-failed` when that failed).
   */
  auth: ["ensure", "renew"],
  /**
   * ping({ timeoutMs }) -> { label, reachable, status?, error? }: whether the backend's service is up (the
   * setup page's status view; needs no session and never throws). `label` names it on the page (t3: "T3");
   * `error`: "timeout", "unreachable" or "not-installed".
   */
  health: ["ping"],
  /** list() -> [{ id, title, workspaceRoot }]; add({ path, title }) -> `project add` output. */
  projects: ["list", "add"],
  /**
   * list({ archived }) -> thread summaries; get(threadId) -> summary or null; snapshot(threadId) -> raw;
   * resolveId(raw) -> full thread id from a short one (the bot's log first, then the backend's threads).
   * Summary: { id, title, projectId, status, settled, archived, instanceId, model, worktreePath, branch }.
   */
  threads: ["list", "get", "snapshot", "resolveId"],
  /**
   * launchOptions() -> { required: [name] }: the `launch` options this backend needs besides the ones every
   * backend takes (--bot, --model, --title), by flag name (t3: "project", "instance"; no I/O). `launch` refuses
   * to start without them, naming them in its usage error, and passes them on (--project as the spec's `project`,
   * --instance to models.validate); the backend checks their values.
   * launch(spec) -> new thread with its first message; send(threadId, text, { attachments, beforeDispatch });
   * landing(threadId, messageId) -> where a sent message ended up; wait(threadId, { timeoutSec }) -> the turn.
   */
  turns: ["launchOptions", "launch", "send", "landing", "wait"],
  /**
   * read(threadId, { last, all, steps, local }) -> { view, cursor } (the `read` view). `local()` -> { cursor, sent }:
   * the bot's read position and the sent log, called only after the thread is fetched, so they cover every
   * message the fetched thread shows (one sent meanwhile is still the bot's).
   */
  messages: ["read"],
  /** answer({ threadId, requestId, answer, answers }); approve({ threadId, requestId, decision }). */
  requests: ["answer", "approve"],
  /** interrupt(threadId); stop(threadId); compact(threadId, { wait, timeoutRaw, beforeDispatch }). */
  control: ["interrupt", "stop", "compact"],
  /**
   * validate({ instanceId, model, effort }) -> { modelSelection, warnings }; instanceOf(threadId) -> id or null;
   * set({ threadId, modelSelection }).
   */
  models: ["validate", "instanceOf", "set"],
  /** settle / unsettle / archive / unarchive(threadId); rename(threadId, title); fork({ threadId, runId, title, shellTitle, botName }). */
  organize: ["settle", "unsettle", "archive", "unarchive", "rename", "fork"],
  /**
   * autoResume(threadId, { off, runId, onlyIfUnset, stillWanted }): the backend resumes a thread stopped by a
   * usage limit once it resets. `runId`: only for that run (else code "moved-on"); `onlyIfUnset`: never over a
   * recovery already set for the run (code "already-set"); `stillWanted()`: checked last, right before the
   * change is sent (false: code "cancelled", nothing sent). Refusals: "not-limited", "no-reset-time".
   */
  limits: ["autoResume"],
  /** read() -> `usage` output; wakeReader() -> { forWake(instanceId) } (the wake's usage block). */
  usage: ["read", "wakeReader"],
  /** ordinal(runId) -> number: a run's position for ordering. T3 run ids end in ":ordinal:<n>"; others return 0. */
  runs: ["ordinal"],
  /** prepare({ botName, repoPath, branch, base, explainOnly, skipLfs }) -> `worktree` output (t3-specific: which threads hold a worktree). */
  worktrees: ["prepare"],
  /**
   * The watcher's feed, in T3's shell and thread-projection model: snapshot() -> shell;
   * stream({ onValues, onDrop, onConnectFailed, log }) -> { start, stop, connected };
   * projection(threadId, { timeoutMs }).
   * The low-usage pause's messages (lib/usage/pause/actions.js): messageIds() -> { commandId, messageId }, fresh
   * opaque ids for one message (kept by the pause, so a retry or restart sends the same ones and the backend
   * applies it once; no I/O); deliveryFor(projection) -> { mode, delivery? }: how a message reaches the thread's
   * running turn without interrupting it, `mode` "steer" | "queue" (`delivery` set, handed back to message),
   * "none" (it can't), "idle" (no turn runs) or "held" (a question or approval is pending; no I/O);
   * message(threadId, { text, commandId, messageId, delivery? }): send it (no `delivery`: it starts a turn now).
   * pendingWork(thread) -> [{ id, kind, awaited, description? }]: the work a thread of the feed has handed off
   * and still waits on (no I/O). `kind`: "subagent" (a delegated task), "command" (a background shell
   * command), "monitor" (a watch that can last indefinitely, e.g. on a pull request) or "task" (anything
   * else). `awaited`: the thread's turn carries on when it ends, so its wake is held (lib/watcher/core/planning.js).
   * worktreeSignals(thread) -> Promise<{ dirty: boolean, processes: [{ pid, elapsedSec, comm, cmd }] } | null>:
   * whether the thread's worktree has uncommitted changes and which processes are running inside it.
   * Returns null when the backend can't check (e.g. wrong platform or no worktreePath). Used by
   * stall-worktree.js to detect a stalled turn: dirty + a long-running process = likely hung.
   */
  events: ["snapshot", "stream", "projection", "messageIds", "deliveryFor", "message", "pendingWork", "worktreeSignals"],
});

export const DEFAULT_BACKEND = "t3";
/** Environment variable that selects a backend; unset or blank: DEFAULT_BACKEND. */
export const BACKEND_ENV = envName("BACKEND");

/** A call to a capability the selected backend does not support. */
export class UnsupportedCapabilityError extends Error {
  constructor(backendName, group, method) {
    super(`The "${backendName}" backend does not support ${group} (${group}.${method} was called)`);
    this.name = "UnsupportedCapabilityError";
    this.code = "unsupported-capability";
    this.backend = backendName;
    this.capability = group;
    this.method = method;
  }
}

/** Throws unless `backend` has the contract's shape: a name, connect, and whole capability groups. */
export function assertBackend(backend) {
  if (!backend || typeof backend.name !== "string" || !/^[a-z][a-z0-9-]*$/.test(backend.name)) {
    throw new Error("A backend needs a lower-case name");
  }
  if (typeof backend.connect !== "function") throw new Error(`Backend "${backend.name}" needs connect()`);
  for (const key of Object.keys(backend)) {
    if (key !== "name" && key !== "connect" && !Object.hasOwn(CAPABILITIES, key)) {
      throw new Error(`Backend "${backend.name}" has an unknown capability group "${key}"`);
    }
  }
  for (const [group, methods] of Object.entries(CAPABILITIES)) {
    const impl = backend[group];
    if (impl === undefined) continue;
    const missing = methods.filter((m) => typeof impl?.[m] !== "function");
    if (missing.length) {
      throw new Error(`Backend "${backend.name}" supports ${group} only in part (missing ${missing.join(", ")}); a group is all or nothing`);
    }
  }
  return backend;
}

/** Capability groups a backend supports. */
export function supportedCapabilities(backend) {
  return Object.keys(CAPABILITIES).filter((g) => backend[g] !== undefined);
}

/** Built-in backends. A new one: a module next to t3.js, added here. */
const BACKENDS = new Map([t3Backend].map((b) => [assertBackend(b).name, b]));

/** Add a backend at run time (tests); returns a function that removes it again. */
export function registerBackend(backend) {
  assertBackend(backend);
  if (BACKENDS.has(backend.name)) throw new Error(`Backend "${backend.name}" is already registered`);
  BACKENDS.set(backend.name, backend);
  return () => {
    if (BACKENDS.get(backend.name) === backend) BACKENDS.delete(backend.name);
  };
}

export function knownBackends() {
  return [...BACKENDS.keys()];
}

/** The backend name to use: `name` if given, else BACKEND_ENV, else the default; lower-cased. */
export function backendName({ name, env = process.env } = {}) {
  const raw = name ?? envValue("BACKEND", env);
  return String(raw ?? "").trim().toLowerCase() || DEFAULT_BACKEND;
}

/** The selected backend; throws (naming the known ones) when there is none by that name. */
export function selectBackend(opts = {}) {
  const wanted = backendName(opts);
  const backend = BACKENDS.get(wanted);
  if (backend) return backend;
  const shown = wanted.replace(/[^\w.-]/g, "?").slice(0, 40);
  const err = new Error(`Unknown backend "${shown}" (known: ${knownBackends().join(", ")}); check ${envName("BACKEND")}`);
  err.code = "unknown-backend";
  throw err;
}

/**
 * The selected backend bound to `bot`'s session (no I/O until a method needs it). Every capability
 * group is present on the worker; one the backend lacks throws UnsupportedCapabilityError when used.
 * @param {{ bot?: string, name?: string, env?: object, backend?: object }} [opts] `bot` may be left out
 *   (any bot's session, e.g. the watcher's); `backend` (tests) skips the selection.
 */
export function openWorker({ bot, name, env, backend } = {}) {
  const impl = backend ? assertBackend(backend) : selectBackend({ name, env });
  let pending = null;
  const session = {
    bot,
    /** The session's credentials, read once and reused; a failed read is retried on the next call. */
    connect: () => {
      if (!pending) {
        const attempt = Promise.resolve()
          .then(() => impl.connect({ bot }))
          .catch((e) => {
            // Only this attempt is forgotten: one superseded by reset() must not drop a newer session.
            if (pending === attempt) pending = null;
            throw e;
          });
        pending = attempt;
      }
      return pending;
    },
    /** Forget the credentials (a request failed): the next call reads them again. */
    reset: () => {
      pending = null;
    },
  };
  const worker = {
    backend: impl.name,
    bot,
    /** Read the session now (where a command used to read its token); the credentials stay in the backend. */
    connect: async () => {
      await session.connect();
    },
    reset: () => session.reset(),
    supports: (group) => impl[group] !== undefined,
  };
  for (const [group, methods] of Object.entries(CAPABILITIES)) {
    const groupImpl = impl[group];
    worker[group] = Object.freeze(
      Object.fromEntries(
        methods.map((m) => [
          m,
          groupImpl === undefined
            ? () => {
                throw new UnsupportedCapabilityError(impl.name, group, m);
              }
            : (...args) => groupImpl[m](session, ...args),
        ]),
      ),
    );
  }
  return Object.freeze(worker);
}
