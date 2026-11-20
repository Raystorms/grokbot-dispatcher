/** Rejects with `message` if `promise` hasn't settled within `ms`; the timer doesn't keep the process up. */
export function withTimeout(promise, ms, message = "timed out") {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** A `--timeout <sec>` value: a positive number of seconds, `defaultSec` when not given. */
export function parseTimeoutSec(raw, defaultSec = 600) {
  if (raw === undefined || raw === "") return defaultSec;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid --timeout "${raw}" (expected a positive number of seconds)`);
  }
  return n;
}

/** Resolves after `ms`. */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
