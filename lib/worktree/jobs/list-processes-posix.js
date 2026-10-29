import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Parse ps `etime` output ([[DD-]HH:]MM:SS) to seconds.
 * Linux ps has `etimes` (seconds directly), but macOS only has `etime` (human format).
 * @param {string} s
 * @returns {number}
 */
function parseEtime(s) {
  const t = s.trim();
  const dash = t.indexOf("-");
  let days = 0, rest = t;
  if (dash > 0) { days = parseInt(t.slice(0, dash), 10); rest = t.slice(dash + 1); }
  const parts = rest.split(":").map(Number);
  if (parts.length === 3) return ((days * 24 + parts[0]) * 60 + parts[1]) * 60 + parts[2];
  if (parts.length === 2) return (days * 24 * 60 + parts[0]) * 60 + parts[1];
  return NaN;
}

/**
 * Every process's current working directory (`lsof`, the cwd fd only), as pid -> cwd; null when lsof fails.
 * It lists the whole machine, so one call serves every worktree (see lib/worktree/signals.js).
 * @param {{ exec?: typeof execFileAsync }} [deps]
 * @returns {Promise<Map<number, string> | null>}
 */
export async function readCwdTable(deps = {}) {
  // lsof -Fpn -d cwd: output each process's pid (p<n>) and file name (n<path>), cwd fd only.
  let lsofOut;
  try {
    ({ stdout: lsofOut } = await (deps.exec ?? execFileAsync)("lsof", ["-Fpn", "-d", "cwd", "-n", "-P"], {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    }));
  } catch {
    return null;
  }

  // Parse: each process produces a `p<pid>` line followed by an `n<cwd>` line.
  const cwdByPid = new Map();
  let currentPid = null;
  for (const line of lsofOut.split("\n")) {
    if (line.startsWith("p")) {
      currentPid = parseInt(line.slice(1), 10);
    } else if (line.startsWith("n") && currentPid != null) {
      cwdByPid.set(currentPid, line.slice(1));
      currentPid = null;
    }
  }
  return cwdByPid;
}

/**
 * List processes whose current working directory is inside `worktreePath` on POSIX systems.
 * Uses `lsof` to map process cwds (readCwdTable, or the table `deps.cwdTable` gives) then `ps` for elapsed time and
 * command info.
 * Returns an array of `{ pid, elapsedSec, comm, cmd }`, or null on Windows or when lsof or ps fails.
 * @param {string} worktreePath
 * @param {object} [deps]
 * @param {string} [deps.platform]
 * @param {() => Promise<Map<number, string> | null>} [deps.cwdTable] a shared table (lib/worktree/signals.js)
 * @param {typeof execFileAsync} [deps.exec]
 */
export async function listProcessesPosix(worktreePath, deps = {}) {
  if ((deps.platform ?? process.platform) === "win32") return null;
  if (!worktreePath) return null;

  const cwdByPid = await (deps.cwdTable ?? (() => readCwdTable(deps)))();
  if (!cwdByPid) return null;

  // Filter to processes whose cwd is the worktree or inside it.
  const prefix = worktreePath.endsWith("/") ? worktreePath : worktreePath + "/";
  const pids = [];
  for (const [p, cwd] of cwdByPid) {
    if (cwd === worktreePath || cwd.startsWith(prefix)) pids.push(p);
  }
  if (!pids.length) return [];

  // ps -o etime= gives [[DD-]HH:]MM:SS elapsed time on both Linux and macOS.
  // (etimes= gives seconds directly but is Linux-only; macOS ps rejects it.)
  let psOut;
  try {
    ({ stdout: psOut } = await (deps.exec ?? execFileAsync)("ps", ["-o", "pid=,etime=,comm=,args=", "-p", pids.join(",")], {
      timeout: 5_000,
    }));
  } catch {
    // ps failed: which of those processes run (and how long) is unknown, not none.
    return null;
  }

  const result = [];
  for (const line of psOut.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(\d+)\s+([\d:-]+)\s+(\S+)\s*(.*)/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    const elapsedSec = parseEtime(m[2]);
    if (!Number.isFinite(pid) || !Number.isFinite(elapsedSec)) continue;
    result.push({ pid, elapsedSec, comm: m[3], cmd: m[4] || m[3] });
  }
  return result;
}
