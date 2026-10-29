/** Timers a test drives by hand (the watcher's feeds and the CLI-session feed take `timers`). */

/** Manual clock: timers fire only when `advance` passes them. */
export function fakeTimers() {
  let now = 0;
  let seq = 0;
  const pending = new Map();
  const add = (fn, ms, every) => {
    const id = ++seq;
    pending.set(id, { at: now + ms, fn, every });
    return id;
  };
  return {
    setTimeout: (fn, ms) => add(fn, ms, 0),
    setInterval: (fn, ms) => add(fn, ms, ms),
    clearTimeout: (id) => pending.delete(id),
    clearInterval: (id) => pending.delete(id),
    now: () => now,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        const [id, timer] = next;
        now = timer.at;
        if (timer.every) timer.at += timer.every;
        else pending.delete(id);
        timer.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}
export const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
