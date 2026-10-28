import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Whether T3 accepted the shared key earlier in one backend call (backend.js `authed`): every request that
 * sends the key (the HTTP snapshots, and the websocket ticket every RPC and so every change goes through)
 * calls noteKeyAccepted when T3 answers it. A refusal that comes after an accepted request may follow a
 * change T3 already made, so that call is not run again.
 */
const calls = new AsyncLocalStorage();

/** Run `fn` as one call; returns { result: fn's promise, use } where `use.accepted` counts the accepted requests. */
export function trackKeyUse(fn) {
  const use = { accepted: 0 };
  return { result: calls.run(use, fn), use };
}

/** A request with the key got an answer other than 401/403. Outside a tracked call it does nothing. */
export function noteKeyAccepted() {
  const use = calls.getStore();
  if (use) use.accepted += 1;
}
