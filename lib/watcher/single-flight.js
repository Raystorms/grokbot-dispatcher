/**
 * Runs `fn` (an async function) one call at a time: a call made while one is under way gets that call's promise
 * instead of starting another. `onDone` runs when the call ends, however it ended, before `busy` reads false.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {() => void} [onDone]
 * @returns {{ run: () => Promise<T>, busy: () => boolean }}
 */
export function singleFlight(fn, onDone) {
  let running = null;
  return {
    run() {
      if (running) return running;
      running = fn().finally(() => {
        running = null;
        onDone?.();
      });
      return running;
    },
    busy: () => running !== null,
  };
}
