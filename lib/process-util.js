import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { codedError } from "./coded-error.js";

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

/** Whether a process of the group led by `pgid` is left (the leader may have exited before the rest; EPERM still counts). `deps.kill` as above. */
export function isGroupAlive(pgid, deps = {}) {
  const kill = deps.kill ?? process.kill.bind(process);
  try {
    kill(-pgid, 0);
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

/** How long a process group asked to stop (SIGTERM) gets before it is killed (SIGKILL). */
const KILL_GRACE_MS = 5_000;

/**
 * Stop a child and everything it started. Windows: `taskkill /T /F` on its pid (a plain kill stops only
 * the direct child, so a grandchild such as the program npx runs would carry on). POSIX: SIGTERM to the
 * child's process group (it must have been spawned `detached`, which makes it a group leader), then
 * SIGKILL to the group KILL_GRACE_MS later for anything that ignored it; the returned function (call it
 * once the child has closed) cancels that when nothing of the group is left: a grandchild with its own
 * output can outlive the child. Without a pid (never started): the child's own kill(). Never throws.
 * `deps`: platform, kill (process.kill), spawn, graceMs.
 * @returns {() => void}
 */
export function killProcessTree(child, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const kill = deps.kill ?? process.kill.bind(process);
  const pid = child?.pid;
  const none = () => {};
  const plainKill = () => {
    try {
      child?.kill?.();
    } catch {
      /* gone already */
    }
  };
  if (!Number.isInteger(pid) || pid <= 0) {
    plainKill();
    return none;
  }
  if (platform === "win32") {
    try {
      // By full path: a `taskkill` earlier on PATH is never run.
      const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      const tk = (deps.spawn ?? spawn)(taskkill, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      tk.on?.("error", plainKill);
    } catch {
      plainKill();
    }
    return none;
  }
  const signalGroup = (sig) => {
    try {
      kill(-pid, sig);
      return true;
    } catch {
      return false; // the group is gone
    }
  };
  if (!signalGroup("SIGTERM")) {
    plainKill();
    return none;
  }
  const timer = setTimeout(() => signalGroup("SIGKILL"), deps.graceMs ?? KILL_GRACE_MS);
  return () => {
    if (!isGroupAlive(pid, { kill })) clearTimeout(timer);
  };
}
