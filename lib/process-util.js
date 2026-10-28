/**
 * Whether a process with this pid exists. A non-positive or non-integer pid is never alive; a process
 * we may not signal (EPERM) still exists. `deps.kill` replaces `process.kill` for tests.
 */
export function isPidAlive(pid, deps = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const kill = deps.kill ?? process.kill.bind(process);
  try {
    kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}
