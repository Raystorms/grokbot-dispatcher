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

const SIGNALS = ["SIGTERM", "SIGINT"];

/**
 * Runs `fn` when the process exits, also on SIGTERM/SIGINT (which end Node without an `exit` event):
 * there it runs `fn`, then raises the signal again with the default handling. Returns the remover.
 */
export function killOnProcessExit(fn) {
  const onSignal = (sig) => {
    remove();
    fn();
    process.kill(process.pid, sig);
  };
  const remove = () => {
    process.off("exit", fn);
    for (const s of SIGNALS) process.off(s, onSignal);
  };
  process.on("exit", fn);
  for (const s of SIGNALS) process.on(s, onSignal);
  return remove;
}
