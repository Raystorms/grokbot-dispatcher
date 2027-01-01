/**
 * Running a queued command: its own output goes where the caller says, without a shell. On Windows a `.cmd` or `.bat`
 * (npm, npx, a tool in node_modules/.bin) can only be run by cmd.exe, so that one gets its arguments escaped for it.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { codedError } from "../coded-error.js";
import { killProcessTree } from "../process-util.js";
import { parsePs } from "./machine.js";

/** What cmd.exe reads as syntax; each is escaped with ^. */
const CMD_META_RE = /([()\][%!^"`<>&|;, *?])/g;
/** An npm shim runs its own command line through cmd.exe again, so what it passes on is escaped twice. */
const NPM_SHIM_RE = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i;

/** `arg` quoted the way a program splits its command line, then escaped for cmd.exe (`twice`: for a shim's second pass). */
export function cmdArgument(arg, twice = false) {
  const quoted = `"${String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  const once = quoted.replace(CMD_META_RE, "^$1");
  return twice ? once.replace(CMD_META_RE, "^$1") : once;
}

/** The file Windows would run for `name`: with its extension from PATHEXT, in `cwd` only when it names a folder. Null: not found. */
function windowsFile(name, { cwd, env, exists }) {
  const value = (key) => Object.entries(env).find(([k]) => k.toUpperCase() === key)?.[1] ?? "";
  const extensions = (value("PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const names = path.win32.extname(name) ? [name, ...extensions.map((e) => name + e)] : extensions.map((e) => name + e);
  const dirs = /[\\/]/.test(name) ? [cwd] : value("PATH").split(";").filter(Boolean);
  for (const dir of dirs) for (const n of names) if (exists(path.win32.resolve(dir, n))) return path.win32.resolve(dir, n);
  return null;
}

/** How to start `argv` without a shell: `{ file, args, windowsVerbatimArguments? }`. */
export function startOf(argv, { cwd = process.cwd(), env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const [name, ...args] = argv;
  if (platform !== "win32") return { file: name, args };
  const file = windowsFile(name, { cwd, env, exists }) ?? name;
  if (!/\.(?:cmd|bat)$/i.test(file)) return { file, args };
  if (args.some((a) => /[\r\n]/.test(a))) throw codedError(`${path.win32.basename(file)} is a batch file, and cmd.exe cuts an argument at its line break`, "compute-not-started");
  const twice = NPM_SHIM_RE.test(file);
  const line = [path.win32.normalize(file).replace(CMD_META_RE, "^$1"), ...args.map((a) => cmdArgument(a, twice))].join(" ");
  return { file: path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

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
