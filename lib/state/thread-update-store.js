import { readJsonSafe, withFileLockAsync, writeJsonAtomic } from "../json-store.js";
import { threadUpdatePath } from "../paths.js";
import { commandDigest } from "./command-keys.js";

function statePath(threadId) {
  return threadUpdatePath(commandDigest(threadId));
}

/** A corrupt receipt cannot safely be treated as an update that was never sent. */
function read(file) {
  const receipt = readJsonSafe(file, () => ({}), { corrupt: () => null });
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new Error("Thread update receipt is unreadable");
  }
  return receipt;
}

export function readThreadUpdate(threadId) {
  return read(statePath(threadId));
}

/** Serialize the check, reservation, delivery and receipt for a thread across CLI processes. */
export function withThreadUpdate(threadId, fn) {
  const file = statePath(threadId);
  return withFileLockAsync(file, () => fn(read(file), (receipt) => writeJsonAtomic(file, receipt)));
}
