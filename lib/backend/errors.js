/**
 * The errors every backend raises, in a leaf of their own so a backend's folder can throw them without importing
 * the contract (lib/backend/index.js loads every backend, so that import would be a cycle).
 */
import { firstToggle, toggleName } from "../model-toggles.js";
import { codedError } from "../coded-error.js";

/**
 * A call to a capability the selected backend does not support, or a command it refuses (code
 * `unsupported-capability`). The contract builds one for a group the backend leaves out; a backend raises one with
 * `refused` for a command it can't do, with its own reason as the message.
 */
export class UnsupportedCapabilityError extends Error {
  constructor(backendName, group, method, message) {
    super(message ?? `The "${backendName}" backend does not support ${group} (${group}.${method} was called)`);
    this.name = "UnsupportedCapabilityError";
    this.code = "unsupported-capability";
    this.backend = backendName;
    this.capability = group;
    this.method = method;
  }
}

/** The error for a command the backend can't do, saying what to do instead (`message` is shown to the bot as it is). */
export function refused(message) {
  return new UnsupportedCapabilityError(undefined, undefined, undefined, message);
}

/** A typed thread id that no thread has (code `no-thread-match`). */
export function noThreadMatch(typed) {
  return codedError(`No thread matches "${typed}".`, "no-thread-match");
}

/** A typed thread id that more than one thread starts with (code `thread-id-ambiguous`); `ids` are the matches. */
export function ambiguousThread(typed, ids) {
  const message = `Thread id "${typed}" matches ${ids.length} threads (${ids.join(", ")}): give more characters, or the full id.`;
  return codedError(message, "thread-id-ambiguous");
}

export function toggleError(name, message, fix) {
  return Object.assign(refused(message), { check: name, fix, hint: fix });
}

export function toggleBackendError(backend, flags) {
  const key = firstToggle(flags);
  if (key && backend !== "t3") {
    const name = toggleName(key, flags[key]);
    return toggleError(key, `--${name} is unavailable on the "${backend}" backend`, `Drop --${name} or use a supported model on T3 Code.`);
  }
}
