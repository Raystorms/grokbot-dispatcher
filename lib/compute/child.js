/**
 * Running a queued command: its own output goes where the caller says, without a shell. On Windows a `.cmd` or `.bat`
 * (npm, npx, a tool in node_modules/.bin) can only be run by cmd.exe, so that one gets its arguments escaped for it.
 */
import { spawn, spawnSync } from "node:child_process";
import { codedError } from "../coded-error.js";
import { isPidAlive, killProcessTree, startOf } from "../process-util.js";
import { sleep } from "../timeouts.js";
import { parsePs } from "./machine.js";

/**
 * Stop a command and everything it started, from an exit handler (so without waiting). Returns the pids told to stop.
 * On POSIX they are looked up in the process table: a command in its caller's process group has none of its own to signal.
 */
export function stopTree(pid) {
  if (process.platform === "win32") {
    killProcessTree({ pid, kill: () => process.kill(pid) });
    return [pid];
  }
  const table = parsePs(spawnSync("/bin/ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 5_000 }).stdout ?? "");
  const pids = [pid];
  for (const parent of pids) pids.push(...table.filter((p) => p.ppid === parent && !pids.includes(p.pid)).map((p) => p.pid));
  // Its group too, when it leads one: that has what a process that already ended left behind.
  for (const target of [-pid, ...pids]) {
    try {
      process.kill(target, "SIGTERM");
    } catch {
      /* gone, or no group */
    }
  }
  return pids;
}

/** How long a command told to stop gets before it is killed. */
const STOP_GRACE_MS = 5_000;

/** `stopTree`, resolved once all of it is gone: what ignores the stop is killed after STOP_GRACE_MS. */
export async function stopTreeFully(pid) {
  const pids = stopTree(pid);
  for (let waited = 0; pids.some((p) => isPidAlive(p)) && waited < STOP_GRACE_MS; waited += 100) await sleep(100);
  for (const p of pids.filter((left) => isPidAlive(left))) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      /* gone meanwhile */
    }
  }
}

/**
 * Run `argv` to its end. Resolves for any exit (`{ exitCode, signal?, timedOut? }`); rejects (`compute-not-started`)
 * only when it can't be started.
 * @param {string[]} argv
 * @param {{ cwd: string, stdio: any[], env?: object, timeoutMs?: number, started?: (pid: number) => void }} opts `env`:
 *   variables added to this process's own. With `timeoutMs` the command gets a process group of its own, so what it
 *   started is stopped with it; without one it stays in this process's, and whoever stops that (Ctrl-C) stops it too.
 */
export function runChild(argv, { cwd, stdio, env = {}, timeoutMs, started }) {
  return new Promise((resolve, reject) => {
    const failed = (e) => reject(e?.code === "compute-not-started" ? e : codedError(`Could not start ${argv[0]}: ${e?.code === "ENOENT" ? "no such program (or folder)" : e?.message}`, "compute-not-started"));
    let child;
    try {
      const { file, args, ...options } = startOf(argv, { cwd });
      child = spawn(file, args, { cwd, stdio, env: { ...process.env, ...env }, windowsHide: true, detached: Boolean(timeoutMs) && process.platform !== "win32", ...options });
    } catch (e) {
      failed(e);
      return;
    }
    let timedOut = false;
    let stopped = () => {};
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          stopped = killProcessTree(child);
        }, timeoutMs)
      : null;
    child.on("error", (e) => {
      clearTimeout(timer);
      failed(e);
    });
    if (child.pid) started?.(child.pid);
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      stopped();
      resolve({ exitCode, ...(signal ? { signal } : {}), ...(timedOut ? { timedOut } : {}) });
    });
  });
}
