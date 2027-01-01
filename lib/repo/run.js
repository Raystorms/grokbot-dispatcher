import { spawn } from "node:child_process";
import { killProcessTree } from "../process-util.js";

/**
 * Running the tools the gate, sync and merge commands need (git, gh, npm, node) as child processes: async, with a
 * timeout that stops the child and everything it started (killProcessTree), and output kept to its last
 * OUTPUT_KEEP_BYTES per stream (a test run prints a lot; its summary is at the end) unless the caller needs all of it.
 */

const OUTPUT_KEEP_BYTES = 256 * 1024;

/** On Windows a `.cmd` shim (npm.cmd) only runs through the shell; the arguments are fixed by the caller, never typed in. */
const needsShell = (cmd, platform) => platform === "win32" && /\.(cmd|bat)$/i.test(cmd);

/**
 * Run `cmd args` and collect its output. Never rejects for the child's own failure: a non-zero exit, a timeout or
 * a command that can't start is in the result (`code` null and `error` when it didn't start).
 * The timer is local, not withTimeout (lib/timeouts.js): it resolves with `timedOut` and tears the child down.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd: string, timeoutMs?: number, env?: object, platform?: string, keepBytes?: number, started?: (pid: number) => void }} opts
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string, timedOut: boolean, ms: number, error?: string }>}
 */
export function runProcess(cmd, args, { cwd, timeoutMs = 120_000, env = process.env, platform = process.platform, keepBytes = OUTPUT_KEEP_BYTES, started: onStarted } = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    const out = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    const keep = (name, chunk) => {
      const next = Buffer.concat([out[name], chunk]);
      out[name] = next.length > keepBytes ? next.subarray(next.length - keepBytes) : next;
    };
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        // Its own process group on POSIX, so a timeout stops what it started too.
        detached: platform !== "win32",
        shell: needsShell(cmd, platform),
      });
    } catch (e) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false, ms: 0, error: e?.message ?? String(e) });
      return;
    }
    if (child.pid) onStarted?.(child.pid);
    let timedOut = false;
    let settleKill = () => {};
    const timer = setTimeout(() => {
      timedOut = true;
      settleKill = killProcessTree(child);
    }, timeoutMs);
    child.stdout.on("data", (c) => keep("stdout", c));
    child.stderr.on("data", (c) => keep("stderr", c));
    let startError = null;
    child.on("error", (e) => {
      startError = e;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      settleKill();
      resolve({
        code: startError ? null : code,
        stdout: out.stdout.toString("utf8"),
        stderr: out.stderr.toString("utf8"),
        timedOut,
        ms: Date.now() - started,
        ...(startError ? { error: startError.message } : {}),
      });
    });
  });
}

/** `npm` as this platform runs it. */
export const npmCommand = (platform = process.platform) => (platform === "win32" ? "npm.cmd" : "npm");
