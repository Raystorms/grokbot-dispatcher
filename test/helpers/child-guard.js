import { after } from "node:test";

/**
 * Register an `after` hook that fails the test file if any child processes are still running
 * when all tests finish. Call once at the top of a test file that spawns child processes.
 */
export function guardChildProcesses() {
  // Node.js exposes child processes as "ProcessWrap" in getActiveResourcesInfo(), not "ChildProcess".
  const isChild = (r) => r === "ProcessWrap";
  const before = process.getActiveResourcesInfo().filter(isChild).length;
  after(async () => {
    // ProcessWrap handles for recently-exited children are closed in the event loop's
    // close-callbacks phase, which runs after the check (setImmediate) phase but before
    // the next timer. One setTimeout(0) advances past that phase so the count only
    // reflects processes that are genuinely still alive.
    await new Promise((r) => setTimeout(r, 0));
    const leaked = process.getActiveResourcesInfo().filter(isChild).length - before;
    if (leaked > 0) throw new Error(`${leaked} child process(es) still running after all tests; kill them in an after/afterEach hook or call child.unref() if intentionally detached`);
  });
}
