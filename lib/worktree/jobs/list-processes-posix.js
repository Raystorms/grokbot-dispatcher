import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * List processes whose current working directory is inside `worktreePath` on POSIX systems.
 * Uses `lsof` to map process cwds then `ps` for elapsed time and command info.
 * Returns an array of `{ pid, elapsedSec, comm, cmd }`, or null on Windows or when lsof fails.
 * @param {string} worktreePath
 * @param {object} [deps]
 * @param {string} [deps.platform]
 */
export async function listProcessesPosix(worktreePath, deps = {}) {
  if ((deps.platform ?? process.platform) === "win32") return null;
  if (!worktreePath) return null;

  // lsof -Fpn -d cwd: output each process's pid (p<n>) and file name (n<path>), cwd fd only.
  let lsofOut;
  try {
    ({ stdout: lsofOut } = await execFileAsync("lsof", ["-Fpn", "-d", "cwd", "-n", "-P"], {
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

  // Filter to processes whose cwd is the worktree or inside it.
  const prefix = worktreePath.endsWith("/") ? worktreePath : worktreePath + "/";
  const pids = [];
  for (const [p, cwd] of cwdByPid) {
    if (cwd === worktreePath || cwd.startsWith(prefix)) pids.push(p);
  }
  if (!pids.length) return [];

  // ps -o pid=,etimes=,comm=,args= -p <pids>: elapsed seconds, name, and full command.
  let psOut;
  try {
    ({ stdout: psOut } = await execFileAsync("ps", ["-o", "pid=,etimes=,comm=,args=", "-p", pids.join(",")], {
      timeout: 5_000,
    }));
  } catch {
    return [];
  }

  const result = [];
  for (const line of psOut.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s*(.*)/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    const elapsedSec = parseInt(m[2], 10);
    if (!Number.isFinite(pid) || !Number.isFinite(elapsedSec)) continue;
    result.push({ pid, elapsedSec, comm: m[3], cmd: m[4] || m[3] });
  }
  return result;
}
