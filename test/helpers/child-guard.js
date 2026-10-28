import { after } from "node:test";

/**
 * Register an `after` hook that fails the test file if any child processes are still running
 * when all tests finish. Call once at the top of a test file that spawns child processes.
 */
export function guardChildProcesses() {
  const before = process.getActiveResourcesInfo().filter((r) => r === "ChildProcess").length;
  after(() => {
    const leaked = process.getActiveResourcesInfo().filter((r) => r === "ChildProcess").length - before;
    if (leaked > 0) throw new Error(`${leaked} child process(es) still running after all tests; kill them in an after/afterEach hook or call child.unref() if intentionally detached`);
  });
}
