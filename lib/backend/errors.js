/**
 * The errors every backend raises, in a leaf of their own so a backend's folder can throw them without importing
 * the contract (lib/backend/index.js loads every backend, so that import would be a cycle).
 */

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
  return Object.assign(new Error(`No thread matches "${typed}".`), { code: "no-thread-match" });
}

/** A typed thread id that more than one thread starts with (code `thread-id-ambiguous`); `ids` are the matches. */
export function ambiguousThread(typed, ids) {
  const message = `Thread id "${typed}" matches ${ids.length} threads (${ids.join(", ")}): give more characters, or the full id.`;
  return Object.assign(new Error(message), { code: "thread-id-ambiguous" });
}

export function fastModeError(message, fix) {
  return Object.assign(refused(message), { check: "fast", fix, hint: fix });
}

export function fastBackendError(backend) {
  return fastModeError(`--fast is unavailable on the "${backend}" backend`, "Drop --fast or use a Codex thread on T3 Code.");
}
