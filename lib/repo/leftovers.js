import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readCwdTable } from "../worktree/jobs/list-processes-posix.js";
import { listProcesses } from "../worktree/jobs/list-processes-win.js";
import { redactStrict } from "../redact.js";
import { cutText } from "../wake/result.js";

const execFileAsync = promisify(execFile);

/**
 * Processes a test run left behind in a checkout (the gate's `leftovers` check): what runs inside the checkout after
 * the tests that wasn't there before them, and any of this repository's own test helpers (TEST_HELPER_RE) running
 * from it at all. Only looked at, never stopped. A process runs inside the checkout when its working directory is in
 * it or its command line names a path in it. The caller and its ancestors never count (the agent that runs the gate
 * may itself sit in the checkout).
 */

/** Stand-ins the test suite starts (test/tray-fake-helper.mjs, test/helpers/): one still running is a leaked child. */
export const TEST_HELPER_RE = /tray-fake-helper|fake-claude\.mjs|fake-codex-daemon/i;
const CMD_MAX = 200;

const norm = (p, win) => {
  let s = String(p ?? "");
  if (win) s = s.replace(/\//g, "\\").replace(/^\\\\\?\\/, "").toLowerCase();
  return s.replace(/[\\/]+$/, "");
};

/** `p` is `root` or inside it. */
function inside(p, root, win) {
  const d = norm(p, win);
  const sep = win ? "\\" : "/";
  return Boolean(d) && (d === root || d.startsWith(`${root}${sep}`));
}

/** The command line names a path inside `root` (the root followed by a separator, quote, space or the end). */
function names(cmd, root, win) {
  const c = win ? String(cmd ?? "").replace(/\//g, "\\").toLowerCase() : String(cmd ?? "");
  for (let i = c.indexOf(root); i >= 0; i = c.indexOf(root, i + 1)) {
    const next = c[i + root.length];
    if (next === undefined || next === "/" || next === "\\" || next === '"' || next === "'" || next === " ") return true;
  }
  return false;
}

/** Every process as `{ pid, ppid, cmd, cwd }`, or null when the table can't be read. */
async function processTable(deps) {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    const list = await listProcesses({ platform }).catch(() => null);
    return list ? list.map((p) => ({ pid: p.pid, ppid: p.ppid, cmd: p.cmd || p.name, cwd: p.cwd })) : null;
  }
  const exec = deps.exec ?? execFileAsync;
  let psOut;
  try {
    ({ stdout: psOut } = await exec("ps", ["-axo", "pid=,ppid=,args="], { timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }));
  } catch {
    return null;
  }
  const cwds = (await (deps.cwdTable ?? (() => readCwdTable({ exec })))()) ?? new Map();
  const out = [];
  for (const line of psOut.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3], cwd: cwds.get(Number(m[1])) ?? "" });
  }
  return out;
}

/**
 * The processes running inside `checkout`, not counting this process and its ancestors; null when the process table
 * can't be read. `deps.table` replaces the scan (tests).
 * @returns {Promise<{ pid: number, cmd: string }[] | null>}
 */
export async function processesInside(checkout, deps = {}) {
  const win = (deps.platform ?? process.platform) === "win32";
  const table = await (deps.table ?? (() => processTable(deps)))();
  if (!table) return null;
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const mine = new Set();
  for (let pid = deps.pid ?? process.pid; pid && !mine.has(pid); pid = byPid.get(pid)?.ppid) mine.add(pid);
  const root = norm(checkout, win);
  return table
    .filter((p) => !mine.has(p.pid) && (inside(p.cwd, root, win) || names(p.cmd, root, win)))
    .map((p) => ({ pid: p.pid, cmd: p.cmd }));
}

/**
 * What the tests left: processes in `after` that weren't in `before` (same pid and command line), and any test
 * helper, before or not. Command lines are redacted and cut.
 */
export function leftoverProcesses(before, after) {
  const was = new Set((before ?? []).map((p) => `${p.pid}\u0000${p.cmd}`));
  return (after ?? [])
    .filter((p) => TEST_HELPER_RE.test(p.cmd) || !was.has(`${p.pid}\u0000${p.cmd}`))
    .map((p) => ({ pid: p.pid, cmd: cutText(redactStrict(String(p.cmd).slice(0, 4 * CMD_MAX)), CMD_MAX).text }));
}
