// Over 400 lines: most of it is the contract's documentation (CAPABILITIES, group by group), kept next to the worker
// that enforces it so a backend's author reads the contract in one place; openThreadWorker's routing is the rest.
import { t3Backend } from "./t3/backend.js";
import { claudeBackend } from "./claude/backend.js";
import { codexBackend } from "./codex/backend.js";
import { DEFAULT_BACKEND, recordBackend } from "./default.js";
import { UnsupportedCapabilityError } from "./errors.js";
import { envName, envValue } from "../env.js";
import { botThreads } from "../state/thread-store.js";
import { sameThreadId } from "../thread-id-forms.js";

/**
 * Worker-side backends: what runs the threads the bots drive. The commands (lib/cli/commands/) and the
 * watcher (lib/watcher/runtime.js) reach the worker side only through a worker (`openWorker`): a backend
 * bound to one bot's session. A command about a thread opens the worker of the backend that owns it
 * (`openThreadWorker`; each thread's record in the thread store names its backend); any other command, the
 * selected one. The watcher runs one worker per backend with tracked threads. The built-in backends: `t3`
 * (T3 Code, the default), `claude` (Claude Code's background sessions, lib/backend/claude/backend.js) and `codex`
 * (Codex threads on the user's Codex app-server daemon, lib/backend/codex/backend.js).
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
   * status({ timeoutMs }) -> { label, state, hint?, detail? }: whether the backend can be used (lib/backend/status.js:
   * the setup page, `doctor`). `state`: "ready", "not-installed", "needs-login" (installed, not signed in or its
   * login refused) or "unreachable" (not running, not answering, or it failed); `hint`: how to fix it, one sentence;
   * `detail`: a few words more. Starts nothing a model runs in, prints and keeps no token, needs no session and never
   * throws. `label` names the backend on the page (t3: "T3 Code").
   */
  health: ["status"],
  /** list() -> [{ id, title, workspaceRoot }]; add({ path, title }) -> `project add` output. */
  projects: ["list", "add"],
  /**
   * list({ archived }) -> thread summaries; get(threadId) -> summary or null; snapshot(threadId) -> raw;
   * resolveId(raw) -> full thread id from a short one (the bot's threads in the store first, its own backend's only, then the
   * backend's threads); a short id that matches nothing throws code "no-thread-match", one that matches
   * several code "thread-id-ambiguous". owns(id) -> boolean, no I/O: `id` is a full id of this backend's
   * (t3: it holds a `:`), which is how a thread no bot logged is routed to its backend.
   * Summary: { id, title, projectId, status, settled, archived, instanceId, model, worktreePath, branch }, plus
   * `open` on a CLI backend (claude, codex): the exact command that opens the session live, and `appLink` where
   * the backend's desktop app has a link that opens it (codex: the ChatGPT app), and `holdsWorktree` on t3 (whether the
   * thread still holds its worktree: not settled, archived or deleted, or a run going or a request waiting), and
   * `snoozed: true` while a backend with `snooze` shows the thread snoozed (plus `snoozedUntil` for a snooze with a
   * wake time, one set in the backend's own app).
   */
  threads: ["list", "get", "snapshot", "resolveId", "owns"],
  /**
   * of(threadId, { timeoutMs }) -> what the thread's current turn is doing, for `threads --bot`: `{ runId, state, since, steps,
   * step?: { title, open, since }, waitingOn?: [title], lastMessage? }` (one line each, step titles and the message
   * redacted with redactStrict), or null when the thread has no run. A backend that can't tell leaves the group out
   * (claude, codex), so `threads` spends no read on it.
   */
  progress: ["of"],
  /**
   * of(threadId) -> what `send`'s cold-and-large guard needs (lib/context-guard.js), read without a turn in the thread,
   * or null when the backend can't tell: `{ provider, active, lastActivityAt, tokens, tokensFrom, firstPrompt,
   * lastReply }`. `provider`: the model provider's key (`claude`, `codex`, ...), which picks the cache lifetime;
   * `active`: a run is going or queued (warm); `lastActivityAt`: ISO time of the thread's last model activity;
   * `tokens`: its context size, as the backend reports it (`tokensFrom: "reported"`) or estimated from its token
   * usage (`"estimate"`), null when unknown; `firstPrompt` / `lastReply`: its first user message and last assistant
   * message, for the handoff. A backend with no such data leaves the group out (codex): its sends aren't checked.
   */
  context: ["of"],
  /**
   * launchOptions() -> { required: [name], optional?: [name] }: the `launch` options this backend needs besides
   * the ones every backend takes (--bot, --model, --title), by flag name (t3: "project", "instance"; no I/O), and
   * the backend's own ones it also takes (claude: "remote-control"; a backend that names none takes none: `launch`
   * refuses them). `launch` refuses to start without the required ones, naming them in its usage error, and passes
   * them on (--project as the spec's `project`, --instance to models.validate, --remote-control as the spec's
   * `remoteControl`); the backend checks their values.
   * launch(spec) -> new thread with its first message; send(threadId, text, { attachments, beforeDispatch, fold,
   * ownMessage }) (`fold`: append to the bot's own message still queued in the thread, `ownMessage(messageId)` saying
   * which are the bot's; a backend with no queue sends as usual and says nothing of it; `beforeDispatch(messageId,
   * { fold: true })` for a fold, whose message id was there before);
   * landing(threadId, messageId) -> where a sent message ended up; wait(threadId, { timeoutSec }) -> the turn.
   */
  turns: ["launchOptions", "launch", "send", "landing", "wait"],
  /**
   * read(threadId, { last, all, steps, local }) -> { view, cursor } (the `read` view). `local()` -> { cursor, sent }:
   * the bot's read position and the sent log, called only after the thread is fetched, so they cover every
   * message the fetched thread shows (one sent meanwhile is still the bot's).
   */
  messages: ["read"],
  /** answer({ threadId, requestId, answer, answers }); approve({ threadId, requestId, decision }); pending(threadId, { timeoutMs }) -> [{ type: "question" | "approval", requestId, questions? (how many), kind?, decisions? (offered) }]: the open ones `answer` / `approve` can resolve (`send`'s check). */
  requests: ["answer", "approve", "pending"],
  /** interrupt(threadId); stop(threadId); compact(threadId, { wait, timeoutRaw, beforeDispatch }). */
  control: ["interrupt", "stop", "compact"],
  /**
   * release(threadId) -> { released, pending?, reason?, note?, appLink? }: the user takes the thread over (`takeover`),
   * so the backend lets go of whatever keeps it open, and the user can continue it in the backend's own app.
   * `pending`: let go of once its running turn ends; `reason` / `note`: why it is kept; `appLink`: a link that
   * opens it in that app. A backend that holds nothing open leaves the group out (t3, claude).
   */
  handoff: ["release"],
  /**
   * validate({ instanceId, model, effort }) -> { modelSelection, warnings }; instanceOf(threadId) -> id or null;
   * set({ threadId, modelSelection }).
   */
  models: ["validate", "instanceOf", "set"],
  /** settle / unsettle / archive / unarchive(threadId); rename(threadId, title); fork({ threadId, runId, title, shellTitle, botId }). */
  organize: ["settle", "unsettle", "archive", "unarchive", "rename", "fork"],
  /**
   * snooze(threadId) / unsnooze(threadId) -> { snoozed }: put the thread on hold in the backend's own snooze state with
   * no wake time (until it is unsnoozed), settled threads too, and take it off again. While the backend shows a thread
   * snoozed, the watcher holds its wakes (states recorded, not sent) and arms no limit resume for it. A backend with
   * no snooze of its own leaves the group out (claude, codex).
   */
  snooze: ["snooze", "unsnooze"],
  /**
   * autoResume(threadId, { off, runId, onlyIfUnset, stillWanted }): the backend resumes a thread stopped by a
   * usage limit once it resets. `runId`: only for that run (else code "moved-on"); `onlyIfUnset`: never over a
   * recovery already set for the run (code "already-set"); `stillWanted()`: checked last, right before the
   * change is sent (false: code "cancelled", nothing sent). Refusals: "not-limited", "no-reset-time".
   */
  limits: ["autoResume"],
  /** read() -> `usage` output; wakeReader() -> { forWake(instanceId) } (the wake's usage block). */
  usage: ["read", "wakeReader"],
  /** disabled({ project, threadId, instances }) -> { <id>: reason }: those of `instances` it won't start a thread on in `project` (else `threadId`'s project, else anywhere); a pick skips them. */
  instances: ["disabled"],
  /** ordinal(runId) -> number: a run's position for ordering. T3 run ids end in ":ordinal:<n>"; others return 0. */
  runs: ["ordinal"],
  /**
   * prepare({ botId, repoPath, branch, base, explainOnly, skipLfs }) -> `worktree` output (t3-specific: which threads hold a worktree).
   * holders({ path }) -> { holders: [{ threadId, reason }], checked, warning? }: this backend's threads, any bot's,
   * that hold the checkout at `path` (not settled), so `sync` leaves it alone; `checked: false` when the backend
   * couldn't be asked and answered from what was logged.
   */
  worktrees: ["prepare", "holders"],
  /**
   * The watcher's feed, in T3's shell and thread-projection model: snapshot() -> shell;
   * stream({ onValues, onDrop, onConnectFailed, log, act }) -> { start, stop, connected }; `act` false: a dry run (or a
   * watcher with a folder of its own), which changes no session (claude: no Remote Control turned off);
   * projection(threadId, { timeoutMs }).
   * The low-usage pause's messages (lib/watcher/core/pause/actions.js): messageIds() -> { commandId, messageId }, fresh
   * opaque ids for one message (kept by the pause, so a retry or restart sends the same ones and the backend
   * applies it once; no I/O); deliveryFor(projection) -> { mode, delivery? }: how a message reaches the thread's
   * running turn without interrupting it, `mode` "steer" (into the running turn; `delivery` set, handed back to
   * message), "none" (it can't; a message only queued behind the turn counts as can't), "idle" (no turn runs) or
   * "held" (not now: a question or approval is pending, or what the turn can take isn't known yet; no I/O);
   * message(threadId, { text, commandId, messageId, delivery? }): send it (no `delivery`: it starts a turn now; with
   * one: into the running turn only, and `{ turnEnded: true }` with nothing sent when the backend finds no turn running).
   * pendingWork(thread) -> [{ id, kind, awaited, progress?, description? }]: the work a thread of the feed has
   * handed off and still waits on (no I/O). `kind`: "subagent" (a delegated task), "command" (a background shell
   * command), "monitor" (a watch that can last indefinitely, e.g. on a pull request) or "task" (anything
   * else). `awaited`: the thread's turn carries on when it ends, so its wake is held (lib/wake/derive.js).
   * `progress`: a monitor that wakes the turn with each update it reports, held like a command, not capped as a watch.
   * worktreeSignals(thread) -> Promise<{ dirty: boolean, processes: [{ pid, elapsedSec, comm, cmd }] } | null>:
   * whether the thread's worktree has uncommitted changes and which processes are running inside it.
   * Returns null when the backend can't check (e.g. wrong platform or no worktreePath). Used by
   * stall-worktree.js to detect a stalled turn: dirty + a long-running process = likely hung.
   */
  events: ["snapshot", "stream", "projection", "messageIds", "deliveryFor", "message", "pendingWork", "worktreeSignals"],
});

/** Environment variable that selects a backend; unset or blank: DEFAULT_BACKEND (lib/backend/default.js). */
export const BACKEND_ENV = envName("BACKEND");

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

/** Built-in backends. A new one: a folder next to t3/, its backend added here. */
const BACKENDS = new Map([t3Backend, claudeBackend, codexBackend].map((b) => [assertBackend(b).name, b]));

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

const shownName = (name) => String(name).replace(/[^\w.-]/g, "?").slice(0, 40);

/** The selected backend; throws (naming the known ones) when there is none by that name. */
export function selectBackend(opts = {}) {
  const wanted = backendName(opts);
  const backend = BACKENDS.get(wanted);
  if (backend) return backend;
  const err = new Error(`Unknown backend "${shownName(wanted)}" (known: ${knownBackends().join(", ")}); check ${envName("BACKEND")}`);
  err.code = "unknown-backend";
  throw err;
}

/** The backend registered under `name` (a thread record's), or null. */
export function findBackend(name) {
  return BACKENDS.get(String(name ?? "").trim().toLowerCase()) ?? null;
}

/**
 * The selected backend (or `backend`) bound to `bot`'s session (no I/O until a method needs it). Every capability
 * group is present on the worker; one the backend lacks throws UnsupportedCapabilityError when used.
 * @param {{ bot?: string, name?: string, env?: object, backend?: object }} [opts] `bot` may be left out
 *   (any bot's session, e.g. the watcher's); `backend` (tests) skips the selection.
 */
export function openWorker({ bot, name, env, backend, dryRun = false } = {}) {
  const impl = backend ? assertBackend(backend) : selectBackend({ name, env });
  let pending = null;
  const session = {
    bot,
    dryRun: Boolean(dryRun),
    /** The session's credentials, read once and reused; a failed read is retried on the next call. */
    connect: () => {
      if (!pending) {
        const attempt = Promise.resolve()
          .then(() => impl.connect({ bot, dryRun: Boolean(dryRun) }))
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

/**
 * The worker of the backend that owns a thread, and the thread's full id, from what was typed after --thread
 * (or as the id positional), full or short:
 * 1. a thread of the bot's in the thread store (by the id as typed, or its other form: lib/thread-id-forms.js): the
 *    backend its record names;
 * 2. a full id a backend takes for one of its own (`threads.owns`): that backend (the selected one first);
 * 3. anything else (a short id): the selected backend and each one the bot has threads on look it up
 *    (`threads.resolveId`), and it must match one thread among them all; a backend that fails to answer,
 *    or a logged thread on a backend this install doesn't have that may match, fails the lookup (its
 *    threads can't be ruled out).
 * The chosen backend's `threads.resolveId` gives the full id, so each backend keeps its own rules for it.
 * @param {string} raw
 * @param {{ bot?: string, name?: string, env?: object, readLog?: (bot: string) => object[] }} [opts]
 *   `name`/`env` select the backend as openWorker does; `readLog` (tests) reads the bot's thread records
 * @returns {Promise<{ worker: ReturnType<typeof openWorker>, threadId: string }>}
 */
export async function openThreadWorker(raw, { bot, name, env, readLog = botThreads, dryRun = false } = {}) {
  const typed = String(raw ?? "").trim();
  const selected = selectBackend({ name, env });
  const workerOf = (backend) => openWorker({ bot, backend, dryRun });
  const records = bot ? readLog(bot) : [];
  // The thread's own record: under the id as typed, else under its other form (a T3 thread is held under one only).
  const logged = typed ? (records.find((r) => r?.threadId === typed) ?? records.find((r) => sameThreadId(r?.threadId, typed))) : undefined;
  let owners;
  if (logged) {
    const backend = findBackend(recordBackend(logged));
    if (!backend) {
      const err = new Error(
        `Thread "${typed}" is run by the "${shownName(recordBackend(logged))}" backend, which this grokbot-dispatcher doesn't have (known: ${knownBackends().join(", ")})`,
      );
      err.code = "unknown-backend";
      throw err;
    }
    owners = [backend];
  } else {
    owners = [...BACKENDS.values()].filter((b) => b.threads !== undefined && ownsId(workerOf(b), typed));
  }
  if (owners.length) {
    const worker = workerOf(owners.includes(selected) ? selected : owners[0]);
    return { worker, threadId: await worker.threads.resolveId(typed) };
  }
  // A short id that may name a thread on a backend this install doesn't have can't be resolved: that backend
  // can't be asked, so another backend's match is not known to be the only one. (Its id rules are unknown too:
  // the id, or its part after the last `:`, starting with what was typed counts as a match.)
  const want = typed.toLowerCase();
  const orphan = want
    ? records.find((r) => {
        if (typeof r?.threadId !== "string" || findBackend(recordBackend(r))) return false;
        const id = r.threadId.toLowerCase();
        return id.startsWith(want) || id.slice(id.lastIndexOf(":") + 1).startsWith(want);
      })
    : undefined;
  if (orphan) {
    const err = new Error(
      `Thread id "${typed}" may name thread ${orphan.threadId}, run by the "${shownName(recordBackend(orphan))}" backend, which this grokbot-dispatcher doesn't have (known: ${knownBackends().join(", ")}): give the full id.`,
    );
    err.code = "unknown-backend";
    throw err;
  }
  const asked = [selected];
  for (const rec of records) {
    const backend = findBackend(recordBackend(rec));
    if (backend && backend.threads !== undefined && !asked.includes(backend)) asked.push(backend);
  }
  if (asked.length === 1) {
    const worker = workerOf(selected);
    return { worker, threadId: await worker.threads.resolveId(typed) };
  }
  const found = [];
  let firstError = null;
  for (const backend of asked) {
    if (backend.threads === undefined) continue;
    const worker = workerOf(backend);
    try {
      found.push({ worker, threadId: await worker.threads.resolveId(typed) });
    } catch (e) {
      // Several threads in one backend is the answer already.
      if (e?.code === "thread-id-ambiguous") throw e;
      if (e?.code !== "no-thread-match") firstError ??= e;
    }
  }
  if (found.length > 1) {
    const err = new Error(`Thread id "${typed}" matches ${found.length} threads (${found.map((f) => f.threadId).join(", ")}): give more characters, or the full id.`);
    err.code = "thread-id-ambiguous";
    throw err;
  }
  // A backend that couldn't be asked may hold a match too: one found elsewhere is not known to be the only one.
  if (firstError) throw firstError;
  if (found.length === 1) return found[0];
  const err = new Error(`No thread matches "${typed}".`);
  err.code = "no-thread-match";
  throw err;
}

/** Whether the worker's backend takes `id` for a full id of its own (a backend whose check fails: no). */
function ownsId(worker, id) {
  if (!id) return false;
  try {
    return worker.threads.owns(id) === true;
  } catch {
    return false;
  }
}
