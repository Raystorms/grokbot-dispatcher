// One watcher core on a fake clock, and the small fixtures the watcher tests share. Each test file keeps the deps it
// overrides (`extra`, spread last) and the way it advances time; what its copies differ in is an option here, never
// a default that changes behaviour (the timer-drain rounds, the `flush` turns, what `persist` captures, the dry run).
import { createWatcherCore } from "../../lib/watcher/core/index.js";

/** A bot's webhook entry, as most watcher tests give it. */
export const BOT = { url: "https://hooks.example/x", key: "k", header: "Authorization" };

/** A delivered POST's reply. */
export const OK = () => ({ ok: true, status: 200, attempts: 1 });

/** A delegated helper that holds a wake: the shape T3 lists under `pendingBackgroundTasks`. */
export const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "review", childThreadId: "thread:delegated-task:x" };

/** Lets pending promise callbacks run: `turns` macrotask turns. */
export const flush = async (turns = 10) => {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
};

/** `isoAt(base, unitMs)(n)`: the ISO time `n` units after `base` (`unitMs` 1000 for seconds, 60_000 for minutes). */
export const isoAt = (base, unitMs = 1) => (n) => new Date(Date.parse(base) + n * unitMs).toISOString();

/** A thread-shell factory: `shellThread(defaults)(overrides)`. The base is what the watcher tests' shells all share. */
export const shellThread = (defaults) => (overrides = {}) => ({
  projectId: "proj_1",
  title: "T",
  status: "completed",
  activeRunId: null,
  pendingRuntimeRequest: null,
  ...defaults,
  ...overrides,
});

/**
 * A watcher core on a fake clock. `now`: the clock's start (ms); `state` (else a new one made at `createdAt`);
 * `clock`: a clock object shared with the test (instead of one made from `now`); `tracked`: the live tracked records the core reads (or a function returning them, read on every call); `bots` and `config`: what `readConfig` returns (`config` may be
 * a function, read on every call); `wakePolicy`: sets `wakeDefaults.wakePolicy`; `persist(state)`: what a state write
 * does; `post(entry, payload, harness)`: replaces the default POST (which records the payload and answers OK);
 * `logEntry(event, fields, harness)`: the record a log line leaves; `later: false`: no `later` dep at all;
 * `flushTurns`: the turns of `flush` its helpers wait; `extra`: deps spread last, so each file keeps what it overrides.
 * Returns the core, the clock, `posts`, `logs`, `timers`, `state`, `tracked` and the helpers below.
 */
export function coreHarness({
  now = 0,
  clock: sharedClock,
  state,
  createdAt = "2026-10-23T06:00:00.000Z",
  tracked = [{ bot: "CoreBot", threadId: "a" }],
  bots = { CoreBot: BOT },
  config,
  wakePolicy,
  persist = () => {},
  post,
  logEntry,
  later = true,
  flushTurns = 10,
  extra = {},
} = {}) {
  const clock = sharedClock ?? { now };
  const posts = [];
  const logs = [];
  const timers = [];
  const st = state ?? { createdAt, threads: {} };
  const h = { clock, posts, logs, timers, state: st, tracked };
  let seq = 1;
  h.core = createWatcherCore({
    ...(wakePolicy ? { wakeDefaults: { wakePolicy } } : {}),
    state: st,
    persist: () => persist(st),
    readTracked: () => (typeof tracked === "function" ? tracked() : tracked),
    readConfig: () => ({ bots, ...(typeof config === "function" ? config() : config) }),
    post: async (entry, payload) => {
      if (post) return post(entry, payload, h);
      posts.push(payload);
      return OK();
    },
    log: (event, fields) => logs.push(logEntry ? logEntry(event, fields, h) : { event, ...fields }),
    now: () => clock.now,
    ...(later ? { later: (ms, fn) => timers.push({ due: clock.now + ms, fn }) } : {}),
    ...extra,
  });
  h.flush = () => flush(flushTurns);
  h.nextSeq = () => ++seq;
  /** Fires the timers that are due now, keeping the rest. */
  h.fireDue = () => {
    for (const t of timers.splice(0)) {
      if (t.due <= clock.now) t.fn();
      else timers.push(t);
    }
  };
  /** `rounds` of: due timers, one evaluate pass, a flush. */
  h.pass = async (rounds = 3) => {
    for (let i = 0; i < rounds; i++) {
      h.fireDue();
      await h.core.evaluate();
      await h.flush();
    }
  };
  /** T3's stream shows these threads as updated. */
  h.stream = (...threads) => h.core.applyStreamValues(threads.map((thread) => ({ kind: "thread.updated", sequence: ++seq, thread })));
  /** The clock at `nowMs`, the stream showing `threads` (when given), then the passes. */
  h.showAt = async (nowMs, ...threads) => {
    clock.now = nowMs;
    if (threads.length) h.stream(...threads);
    await h.pass();
  };
  /** The watcher's first look at `threads`, then one evaluate (and a flush unless `flushAfter` is false). */
  h.snapshot = async (threads, { flushAfter = true } = {}) => {
    h.core.applyHttpSnapshot({ snapshotSequence: 1, threads });
    await h.core.evaluate();
    if (flushAfter) await h.flush();
  };
  /**
   * Moves the clock on by `ms`, firing each timer in due order at its own time, then lands on the end (a flush after
   * each timer; with `flushAfter` one more at the end, with `evaluate` a pass before it).
   */
  h.advance = async (ms, { evaluate = false, flushAfter = true } = {}) => {
    const end = clock.now + ms;
    for (;;) {
      timers.sort((a, b) => a.due - b.due);
      const next = timers[0];
      if (!next || next.due > end) break;
      timers.shift();
      clock.now = Math.max(clock.now, next.due);
      next.fn();
      await h.flush();
    }
    clock.now = end;
    if (evaluate) await h.core.evaluate();
    if (flushAfter) await h.flush();
  };
  return h;
}
