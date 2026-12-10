/**
 * An `Error` with a machine-readable `code` and any other properties the CLI reports (`hint`, `details`, ...).
 * `code` is left off when it is empty; `extra`'s properties follow it, in order. Leaf: imports nothing.
 */
export function codedError(message, code, extra) {
  const err = new Error(message);
  if (code) err.code = code;
  return extra ? Object.assign(err, extra) : err;
}
