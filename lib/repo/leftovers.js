import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readCwdTable } from "../worktree/jobs/list-processes-posix.js";
import { listProcesses } from "../worktree/jobs/list-processes-win.js";
import { redactStrict } from "../redact.js";
import { cutText } from "../text.js";

const execFileAsync = promisify(execFile);

/**
 * Processes a test run left behind in a checkout (the gate's `leftovers` check): what runs inside the checkout after
 * the tests that wasn't there before them, and any of this repository's own test helpers (TEST_HELPER_RE) running
 * from it at all, as long as it is orphaned. Only looked at, never stopped. A process runs inside the checkout when
 * its working directory is in it or its command line names a path in it. The caller and its ancestors never count
 * (the agent that runs the gate may itself sit in the checkout).
 *
 * Orphaned: going up its parents past the ones inside the checkout, the first one outside it is init (pid 1,
 * launchd, systemd) or gone. A child the tests left behind is reparented that way once the run exits; a process
 * another live program owns (an agent running its own tests in the same checkout meanwhile) is not, so it isn't
 * mistaken for one.
 */

/** Stand-ins the test suite starts (test/tray-fake-helper.mjs, test/helpers/): one still running is a leaked child. */
const TEST_HELPER_RE = /tray-fake-helper|fake-claude\.mjs|fake-codex-daemon/i;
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
    return list ? list.map((p) => ({ pid: p.pid, ppid: p.ppid, cmd: p.cmd || p.name, cwd: p.cwd, createdMs: p.createdMs })) : null;
  }
  const exec = deps.exec ?? execFileAsync;
  let psOut;
  try {
    ({ stdout: psOut } = await exec("ps", ["-axo", "pid=,ppid=,args="], { timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }));
  } catch {
    return null;
  }
  // No cwd table is "can't tell", not "nobody is anywhere": an empty one would let every process pass as outside.
  const cwds = await (deps.cwdTable ?? (() => readCwdTable({ exec, platform, procFs: deps.procFs })))();
  if (!cwds) return null;
  const out = [];
  for (const line of psOut.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3], cwd: cwds.get(Number(m[1])) ?? "" });
  }
  return out;
}

/** An init process: what an orphan is reparented to. */
const INIT_RE = /^(?:\S*[\\/])?(?:launchd|systemd|init)(?:\s|$)/;

/**
 * The processes running inside `checkout`, not counting this process and its ancestors, each with whether it is
 * orphaned (see above); null when the process table can't be read. `deps.table` replaces the scan (tests).
 * @returns {Promise<{ pid: number, cmd: string, orphan: boolean }[] | null>}
 */
export async function processesInside(checkout, deps = {}) {
  const win = (deps.platform ?? process.platform) === "win32";
  const table = await (deps.table ?? (() => processTable(deps)))();
  if (!table) return null;
  const byPid = new Map(table.map((p) => [p.pid, p]));
  // A parent created after its child is a reused pid (Windows keeps a dead parent's pid): the real one is gone.
  const parentOf = (p) => {
    const par = byPid.get(p.ppid);
    return par && par.pid !== p.pid && !(par.createdMs > p.createdMs) ? par : null;
  };
  const mine = new Set();
  for (let p = byPid.get(deps.pid ?? process.pid); p && !mine.has(p.pid); p = parentOf(p)) mine.add(p.pid);
  const root = norm(checkout, win);
  const isInside = (p) => inside(p.cwd, root, win) || names(p.cmd, root, win);
  const orphaned = (p) => {
    const seen = new Set();
    let cur = p;
    while (cur && isInside(cur) && !seen.has(cur.pid)) {
      seen.add(cur.pid);
      cur = parentOf(cur);
    }
    return !cur || cur.pid <= 1 || INIT_RE.test(String(cur.cmd ?? ""));
  };
  return table.filter((p) => !mine.has(p.pid) && isInside(p)).map((p) => ({ pid: p.pid, cmd: p.cmd, orphan: orphaned(p) }));
}

/**
 * What the tests left: orphaned processes in `after` that weren't in `before` (same pid and command line), and any
 * orphaned test helper, before or not. Command lines are redacted and cut.
 */
export function leftoverProcesses(before, after) {
  const was = new Set((before ?? []).map((p) => `${p.pid}\u0000${p.cmd}`));
  return (after ?? [])
    .filter((p) => p.orphan !== false && (TEST_HELPER_RE.test(p.cmd) || !was.has(`${p.pid}\u0000${p.cmd}`)))
    .map((p) => ({ pid: p.pid, cmd: cutText(redactStrict(String(p.cmd).slice(0, 4 * CMD_MAX)), CMD_MAX).text }));
}

/**
 * The gate's `leftovers` check over one or more runs, each of which waits for its turn first: what others start in the
 * checkout meanwhile isn't the tests'. `beforeRun` and `afterRun` go around each run (`afterRun` only matters when
 * another one follows), and `report` gives the check.
 * @param {{ scan?: Function, settle: () => Promise<void> }} deps `settle`: gives a run's children a moment to go
 */
export function watchLeftovers(checkout, { scan = processesInside, settle }) {
  const earlier = new Map();
  let before;
  let readable = true;
  const look = async () => {
    const found = await scan(checkout);
    readable &&= Boolean(found);
    return found ?? [];
  };
  return {
    beforeRun: async () => void (before = await look()),
    afterRun: async () => {
      for (const p of leftoverProcesses(before, await look())) earlier.set(p.pid, p);
    },
    async report() {
      if (!before) return { status: "skip", detail: "no tests ran" };
      await settle();
      const now = await look();
      if (!readable) return { status: "skip", detail: "the process table could not be read" };
      const left = new Map([...[...earlier].filter(([pid]) => now.some((p) => p.pid === pid)), ...leftoverProcesses(before, now).map((p) => [p.pid, p])]);
      return left.size ? { status: "fail", detail: `still running: ${[...left.values()].map((p) => `${p.pid} ${p.cmd}`).join("; ")}` } : { status: "pass" };
    },
  };
}
