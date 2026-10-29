/**
 * The watcher's poll loop (lib/watcher/lane.js), with timers injected so it can be tested: the backend's
 * snapshot (`events.snapshot`; t3: `GET /api/orchestration/shell`) every 60 s while its stream is live, every
 * 10 s while it is down, and at once when it drops.
 */

export const POLL_CONNECTED_MS = 60_000;
export const POLL_DISCONNECTED_MS = 10_000;

const realTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h),
};

/**
 * Polls every POLL_CONNECTED_MS while `isConnected()`, else every POLL_DISCONNECTED_MS. `kick()`
 * (the stream dropped) polls at once and continues on the fast interval; never two polls at a time.
 * @param {{ poll: () => Promise<void>, isConnected: () => boolean, timers?: object }} deps
 */
export function createPollLoop(deps) {
  const t = deps.timers ?? realTimers;
  let timer = null;
  let running = false;
  let kickWhileRunning = false;

  const schedule = (ms) => {
    if (timer) t.clearTimeout(timer);
    timer = t.setTimeout(() => {
      timer = null;
      run();
    }, ms);
  };
  async function run() {
    if (running) return;
    running = true;
    try {
      await deps.poll();
    } catch {
      /* poll logs its own errors */
    } finally {
      running = false;
    }
    if (kickWhileRunning) {
      kickWhileRunning = false;
      run();
      return;
    }
    schedule(deps.isConnected() ? POLL_CONNECTED_MS : POLL_DISCONNECTED_MS);
  }

  return {
    /** First poll now (awaitable), then on schedule. */
    start: () => run(),
    /** Catch up at once on what the dropped stream may have missed, then poll fast. */
    kick: () => {
      if (running) {
        kickWhileRunning = true;
        return;
      }
      if (timer) t.clearTimeout(timer);
      timer = null;
      run();
    },
  };
}
