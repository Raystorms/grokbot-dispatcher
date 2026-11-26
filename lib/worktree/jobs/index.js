import path from "node:path";
import { redactStrict } from "../../redact.js";
import { minutesSettingMs } from "../../env.js";
import { cutText } from "../../text.js";
import { isDevServerCmd, isLauncherCmd } from "./dev-servers.js";

/**
 * Background jobs a thread left running in its worktree (tests, a replay, a build), found from the
 * process table. Windows only: command lines come from WMI, and each process's working directory is
 * read from its PEB (a 64-bit PowerShell with a few lines of C#). Elsewhere the scan returns null and
 * nothing is held.
 *
 * What counts as a job (findWorktreeJobs):
 * - its working directory or its command line is inside the worktree;
 * - it was created before the turn ended (plus a short grace), so T3's own `git status` and other
 *   later processes don't count;
 * - between it and T3 (or a Codex runtime) there is a shell (bash, sh, cmd, PowerShell): that is how
 *   a provider runs commands. A provider's own runtime (claude.exe, codex.exe) and what it starts
 *   directly (MCP servers, REPL hosts) has no shell in between and is never a job;
 * - or it is detached (its parent is gone) and its command line names the worktree, or it started
 *   during the turn and runs from the worktree;
 * - never the watcher (or anything it started), another grokbot-dispatcher watcher, T3 itself, or a console host.
 * A shell is listed only when it has no job below it (otherwise the job is listed, not its wrapper).
 *
 * This module is the platform-neutral part (pure: records, samples, the wake block). The Windows
 * process scan is lib/worktree/jobs/list-processes-win.js, the exit watcher lib/worktree/jobs/exit-watch-win.js.
 */

/** Default cap on holding a completed wake for background jobs: the prompt cache lasts an hour. */
export const DEFAULT_JOB_HOLD_MS = 40 * 60_000;
const JOB_HOLD_MIN_MINUTES = 1;
const JOB_HOLD_MAX_MINUTES = 24 * 60;
/** A job may start this long after T3 stamped the turn's end (the stamp and the last command race). */
export const JOB_START_GRACE_MS = 5_000;
/** Jobs (process trees) listed in a wake; the rest are counted in `jobsMore`. */
export const JOBS_MAX = 5;
/** Processes tracked per hold (a build can fan out); the rest are ignored. */
export const JOB_PROCS_MAX = 64;
const JOB_CMD_MAX = 300;
/** Serialized bytes of a command line (Windows paths double their backslashes in JSON). */
const JOB_CMD_MAX_BYTES = 600;
const JOB_NAME_MAX = 80;
/** Two creation times this close are the same process (WMI and .NET round differently). */
export const SAME_PROCESS_MS = 2_000;

const SHELLS = new Set(["bash.exe", "sh.exe", "zsh.exe", "dash.exe", "cmd.exe", "powershell.exe", "pwsh.exe", "bash", "sh", "zsh", "dash"]);
const CONSOLE_HOSTS = new Set(["conhost.exe", "openconsole.exe"]);
const WATCHER_CMD_RE = /grokbot-dispatcher\.mjs["']?\s+watch\s+--run\b/i;
const T3_NAME_RE = /^t3 code\b/i;
/** Codex runs commands from its app server, and on Windows possibly from its sandbox service. */
const CODEX_NAME_RE = /^codex[\w-]*\.exe$/i;

/**
 * The cap in ms: `GROKBOT_DISPATCHER_JOB_HOLD_MINUTES` (env) wins over `jobHoldMinutes` in notify.json, else
 * DEFAULT_JOB_HOLD_MS. Clamped to 1 minute … 24 hours; anything unusable means the default.
 */
export function resolveJobHoldMs({ env = {}, config } = {}) {
  return minutesSettingMs("JOB_HOLD_MINUTES", config?.jobHoldMinutes, env, { minMinutes: JOB_HOLD_MIN_MINUTES, maxMinutes: JOB_HOLD_MAX_MINUTES, defaultMs: DEFAULT_JOB_HOLD_MS });
}

/** Lower case, backslashes, no trailing separator: Windows paths compare case-insensitively. */
function normPath(p) {
  return String(p ?? "")
    .replace(/\//g, "\\")
    .replace(/^\\\\\?\\/, "")
    .toLowerCase()
    .replace(/\\+$/, "");
}

function isInside(dir, root) {
  const d = normPath(dir);
  return Boolean(d) && (d === root || d.startsWith(`${root}\\`));
}

/** The command line names a path inside the worktree (the root followed by a separator, quote or space). */
function cmdNames(cmd, root) {
  const c = String(cmd ?? "").replace(/\//g, "\\").toLowerCase();
  let i = c.indexOf(root);
  while (i >= 0) {
    const next = c[i + root.length];
    if (next === undefined || next === "\\" || next === '"' || next === "'" || next === " ") return true;
    i = c.indexOf(root, i + 1);
  }
  return false;
}

const lower = (s) => String(s ?? "").toLowerCase();

/** Names an MCP server: `@playwright/mcp`, `mcp-server-fetch`, `github-mcp-server`, `start-mcp-server`, `mcp/github`. */
const MCP_NAME_RE = /(?:^|[^a-z0-9])mcp(?:[^a-z0-9]|$)|modelcontextprotocol/i;
/** A script's own file name says nothing about what it is (`test/mcp.test.ts` is a test run). */
const SCRIPT_FILE_RE = /[\\/]?[^\\/]*\.(?:[cm]?[jt]sx?|py|ps1|sh|cmd|bat|exe|json)$/i;

/**
 * `cmd /c <command naming an MCP server>`: how a provider starts an MCP server behind a .cmd shim on
 * Windows (`cmd /c npx -y @playwright/mcp`, `cmd /c uvx … start-mcp-server`), whenever it starts it.
 * Judged by the command line only, so `cmd /c npx playwright test` is still a job.
 */
function isMcpLauncher(cmd) {
  const c = String(cmd ?? "");
  if (!/^\s*"?[^"]*\bcmd(\.exe)?"?\s/i.test(c)) return false;
  const m = /\s\/[ck]\s+(.*)$/i.exec(c);
  if (!m) return false;
  return m[1]
    .split(/[\s"]+/)
    .filter(Boolean)
    .some((w) => MCP_NAME_RE.test(w.replace(SCRIPT_FILE_RE, "")));
}

/**
 * Flags whose value is a secret (`--password hunter2`, `-Token x`). No tokenizing: the first dash-led word naming a
 * secret, wherever it sits (start, after a space, inside quotes), and everything after it to the end of the line is
 * redacted. Over-redacting a harmless `--no-auth` is the price of never leaking a quoted secret.
 */
const SECRET_FLAG_RE = /(-+[\w-]*(?:pass(?:word|wd)?|pwd|token|secret|api[-_]?key|access[-_]?key|private[-_]?key|auth|credential|cookie|session)[\w-]*)([=:]?)(.*)$/i;

/**
 * Processes of the thread's background jobs, roots first. Pure.
 * @param {{ pid: number, ppid: number, name?: string, exe?: string, cmd?: string, cwd?: string, createdMs: number, cpuMs?: number }[]} procs
 * @param {{ worktreePath: string, beforeMs: number, runStartedMs?: number, excludePids?: number[] }} opts
 * @returns {{ pid: number, ppid: number, rootPid: number, name: string, cmd: string, createdMs: number, cpuMs: number }[]}
 */
export function findWorktreeJobs(procs, { worktreePath, beforeMs, runStartedMs, excludePids = [] }) {
  const root = normPath(worktreePath);
  if (!root || !Array.isArray(procs)) return [];
  const byPid = new Map();
  for (const p of procs) if (Number.isInteger(p?.pid) && p.pid > 0) byPid.set(p.pid, p);
  // A parent created after its child is a reused pid: the real parent is gone.
  const parentOf = (p) => {
    const par = byPid.get(p.ppid);
    return par && par.pid !== p.pid && !(par.createdMs > p.createdMs) ? par : null;
  };
  const excluded = new Set(excludePids.filter(Number.isInteger));
  for (const p of byPid.values()) if (WATCHER_CMD_RE.test(String(p.cmd ?? ""))) excluded.add(p.pid);
  const t3Dirs = [...byPid.values()].filter((p) => T3_NAME_RE.test(p.name ?? "") && p.exe).map((p) => normPath(path.win32.dirname(p.exe)));
  const isT3 = (p) => T3_NAME_RE.test(p.name ?? "") || (Boolean(p.exe) && t3Dirs.some((d) => isInside(p.exe, d)));
  const isAnchor = (p) => isT3(p) || CODEX_NAME_RE.test(p.name ?? "");

  /** A provider runtime: Codex, or what T3 starts directly that is not a shell (claude.exe). */
  const isProvider = (p) => CODEX_NAME_RE.test(p.name ?? "") || (!SHELLS.has(lower(p.name)) && !isT3(p) && Boolean(parentOf(p)) && isT3(parentOf(p)));
  /** A shell the provider started to launch an MCP server, not to run a command (isMcpLauncher). */
  const isLauncherShell = (s) => SHELLS.has(lower(s.name)) && isMcpLauncher(s.cmd);

  /** "tool" (a shell between it and T3/Codex), "runtime" (none), "orphan", "foreign", or "watcher". */
  const lineage = (p) => {
    // A shell is itself the tool call (`powershell -Command …`), unless T3 started it (its terminal).
    const own = parentOf(p);
    let viaShell = SHELLS.has(lower(p.name)) && !(own && isT3(own));
    let cur = p;
    for (let depth = 0; depth < 64; depth++) {
      const par = parentOf(cur);
      if (!par) return cur === p || SHELLS.has(lower(cur.name)) ? (viaShell ? "tool" : "orphan") : "foreign";
      if (excluded.has(par.pid)) return "watcher";
      if (isProvider(par) && isLauncherShell(cur)) return "runtime";
      if (isAnchor(par)) return viaShell ? "tool" : "runtime";
      if (SHELLS.has(lower(par.name))) viaShell = true;
      cur = par;
    }
    return "foreign";
  };

  const kept = new Map();
  for (const p of byPid.values()) {
    if (excluded.has(p.pid) || isAnchor(p) || CONSOLE_HOSTS.has(lower(p.name))) continue;
    if (!Number.isFinite(p.createdMs) || !(p.createdMs <= beforeMs)) continue;
    const cwdIn = isInside(p.cwd, root);
    const cmdIn = cmdNames(p.cmd, root);
    if (!cwdIn && !cmdIn) continue;
    const kind = lineage(p);
    const duringRun = Number.isFinite(runStartedMs) && p.createdMs >= runStartedMs;
    if (kind === "tool" || (kind === "orphan" && (cmdIn || (cwdIn && duringRun)))) kept.set(p.pid, p);
  }
  // The shells a job runs in are part of it (`wrapper`): a later command in the same shell (`node
  // prep.mjs; node replay.mjs`) joins the job, and the job runs as long as its shell does. Never T3's
  // own terminal shell.
  const wrappers = new Set();
  for (const p of [...kept.values()]) {
    for (let par = parentOf(p), depth = 0; par && depth < 64; par = parentOf(par), depth++) {
      const above = parentOf(par);
      if (!SHELLS.has(lower(par.name)) || excluded.has(par.pid) || !above || isT3(above)) break;
      kept.set(par.pid, par);
      wrappers.add(par.pid);
    }
  }
  const rootOf = (p) => {
    let top = p;
    for (let par = parentOf(p), depth = 0; par && depth < 64; par = parentOf(par), depth++) if (kept.has(par.pid)) top = par;
    return top.pid;
  };
  const out = [...kept.values()].map((p) => ({
    pid: p.pid,
    ppid: p.ppid,
    rootPid: rootOf(p),
    name: String(p.name ?? ""),
    cmd: String(p.cmd ?? ""),
    createdMs: p.createdMs,
    cpuMs: Number.isFinite(p.cpuMs) ? p.cpuMs : 0,
    ...(wrappers.has(p.pid) ? { wrapper: true } : {}),
  }));
  out.sort((a, b) => Number(b.pid === b.rootPid) - Number(a.pid === a.rootPid) || a.createdMs - b.createdMs || a.pid - b.pid);
  return out.slice(0, JOB_PROCS_MAX);
}

/** Command line for a wake or the state file: cut, redacted, cut again (redaction can only shorten or keep). */
export function cleanCmd(cmd) {
  const flat = String(cmd ?? "").slice(0, 4 * JOB_CMD_MAX).replace(/\s+/g, " ").trim();
  const unflagged = flat.replace(SECRET_FLAG_RE, (m, flag, sep) => `${flag}${sep || " "}[redacted]`);
  const { text, truncated } = cutText(redactStrict(unflagged), JOB_CMD_MAX - 1, JOB_CMD_MAX_BYTES - 3);
  return truncated ? `${text}…` : text;
}

/** What a hold keeps per process (redacted: the state file and the wake both carry it); `devServer` from the whole command line. */
export function jobRecord(p) {
  return {
    pid: p.pid,
    ...(Number.isInteger(p.ppid) ? { ppid: p.ppid } : {}),
    rootPid: p.rootPid ?? p.pid,
    name: String(p.name ?? "").slice(0, JOB_NAME_MAX),
    cmd: cleanCmd(p.cmd),
    startedAt: new Date(p.createdMs).toISOString(),
    cpuMs: Number.isFinite(p.cpuMs) ? p.cpuMs : 0,
    ...(p.wrapper ? { wrapper: true } : {}),
    ...(isDevServerCmd(p.cmd) ? { devServer: true } : isLauncherCmd(p.cmd) ? { launcher: true } : {}),
  };
}

/**
 * A job (one tree's records) that is a dev server left running: every process of it still running is a shell, a launcher
 * above a dev server (`npm start` or `npm run dev:web` above the `vite` it starts: what it starts decides), or a dev server
 * or below one (its bundler, its workerd), and there is one. A test run beside the server in the same shell (`vite & npm
 * test`, or `vite & npm ci`) is other work. A record without `ppid` (a hold from before it was kept) counts as other work.
 */
export function isDevServerJob(tree) {
  const byPid = new Map([...tree.filter((r) => r.endedAt), ...tree.filter((r) => !r.endedAt)].map((r) => [r.pid, r]));
  /** The record and those it runs below, nearest first. */
  const lineOf = (r) => {
    const line = [];
    for (let cur = r; cur && line.length < 64; ) {
      line.push(cur);
      const par = byPid.get(cur.ppid);
      cur = par && par !== cur && !(Date.parse(par.startedAt) > Date.parse(cur.startedAt) + SAME_PROCESS_MS) ? par : null;
    }
    return line;
  };
  const live = tree.filter((r) => !r.endedAt);
  const aboveServer = new Set(live.filter((r) => r.devServer).flatMap((r) => lineOf(r).slice(1)));
  const work = live.filter((r) => !SHELLS.has(lower(r.name)) && !(r.launcher && aboveServer.has(r)));
  return work.length > 0 && work.every((r) => lineOf(r).some((x) => x.devServer));
}

/**
 * Fold a fresh process list into a hold's records (mutates them). A record whose process is gone gets
 * `endedAt` (when it was noticed; the exit watcher has the exact time and code when it could watch it).
 * A new process below a running one (the job started another step) is added.
 * @returns {boolean} whether anything changed
 */
export function updateJobSample(recs, procs, atMs) {
  let changed = false;
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const sameProcess = (rec, p) => Boolean(p) && Math.abs(p.createdMs - Date.parse(rec.startedAt)) <= SAME_PROCESS_MS;
  for (const rec of recs) {
    if (rec.endedAt) continue;
    const p = byPid.get(rec.pid);
    if (sameProcess(rec, p)) {
      const cpu = Number.isFinite(p.cpuMs) ? p.cpuMs : rec.cpuMs;
      rec.prevCpuMs = rec.cpuMs;
      rec.prevSampledAt = rec.sampledAt ?? rec.startedAt;
      rec.cpuMs = cpu;
      rec.sampledAt = new Date(atMs).toISOString();
      changed = true;
    } else {
      rec.endedAt = new Date(atMs).toISOString();
      changed = true;
    }
  }
  // Parents: running records, and ones ended since the last look (a step that exited after starting a
  // worker leaves the worker behind; it is still the job). Repeated, so a new child's child joins too.
  const tracked = new Set(recs.filter((r) => !r.endedAt).map((r) => r.pid));
  // An ended record's pid now held by another process (reused): a child started since that process
  // did is that process's, not the job's.
  const reusedBefore = (r, p) => {
    const now = byPid.get(r.pid);
    return Boolean(r.endedAt) && Boolean(now) && !sameProcess(r, now) && p.createdMs >= now.createdMs;
  };
  const parentRec = (p) =>
    recs.find(
      (r) =>
        r.pid === p.ppid &&
        p.createdMs >= Date.parse(r.startedAt) - SAME_PROCESS_MS &&
        (!r.endedAt || Date.parse(r.endedAt) >= atMs || Date.parse(r.endedAt) >= p.createdMs - SAME_PROCESS_MS) &&
        !reusedBefore(r, p),
    );
  for (let added = true; added && recs.length < JOB_PROCS_MAX; ) {
    added = false;
    for (const p of procs) {
      if (recs.length >= JOB_PROCS_MAX) break;
      if (tracked.has(p.pid) || CONSOLE_HOSTS.has(lower(p.name))) continue;
      // Already a record (one the exit watcher reported ended, which a scan may still list for a moment).
      if (recs.some((r) => r.pid === p.pid && sameProcess(r, p))) continue;
      const par = parentRec(p);
      if (!par) continue;
      recs.push({ ...jobRecord({ ...p, rootPid: par.rootPid }), sampledAt: new Date(atMs).toISOString() });
      tracked.add(p.pid);
      added = changed = true;
    }
  }
  return changed;
}

/**
 * The CPU the live records among `recs` ({ cpuMs, prevCpuMs?, sampledAt?, prevSampledAt?, endedAt? }) used between their
 * last two samples: `cpuMs` now, `usedMs` since the previous sample (a record without one used none), the window
 * (`fromMs`, `toMs`) and `perMin`, the rate (null when the window is unknown). One rule for every "is it doing anything":
 * a job summary's `cpuActive`, and whether busy work puts a stall or a job-running cap wake off (lib/watcher/core/holds-jobs.js).
 */
export function cpuRate(recs) {
  const live = recs.filter((r) => !r.endedAt);
  const cpuMs = live.reduce((s, r) => s + (Number.isFinite(r.cpuMs) ? r.cpuMs : 0), 0);
  const prevMs = live.reduce((s, r) => s + (Number.isFinite(r.prevCpuMs) ? r.prevCpuMs : Number.isFinite(r.cpuMs) ? r.cpuMs : 0), 0);
  const fromMs = Math.min(...live.map((r) => Date.parse(r.prevSampledAt ?? "")).filter(Number.isFinite));
  const toMs = Math.max(...live.map((r) => Date.parse(r.sampledAt ?? "")).filter(Number.isFinite));
  const usedMs = cpuMs - prevMs;
  const known = Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs;
  return { cpuMs, usedMs, fromMs, toMs, perMin: known ? (Math.max(0, usedMs) * 60_000) / (toMs - fromMs) : null };
}

/**
 * The jobs block of a wake: one entry per job (process tree), at most JOBS_MAX. Each has its root
 * process's pid, name, command line, start time and run time; whether any process of the tree still
 * runs; the root's exit code when known; and for a running tree its CPU time, whether that grew
 * between the last two samples (a cheap "still doing something") and whether it is a dev server (`devServer`,
 * counted in `devServersRunning`).
 */
export function summarizeJobs(recs, nowMs) {
  const roots = recs.filter((r) => r.pid === r.rootPid);
  const list = roots.map((root) => {
    const tree = recs.filter((r) => r.rootPid === root.pid);
    // Reported through its first real command, not the shell it runs in (whose pid is `shellPid`).
    const main = tree.filter((r) => !r.wrapper).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))[0] ?? root;
    const running = tree.some((r) => !r.endedAt);
    const started = Date.parse(main.startedAt);
    // Until its last real process ended (exact from the exit watcher; a shell's end is only when a scan noticed).
    const endOf = (rs) => Math.max(...rs.map((r) => Date.parse(r.endedAt)).filter(Number.isFinite));
    const realEnd = endOf(tree.filter((r) => !r.wrapper));
    const ended = running ? NaN : Number.isFinite(realEnd) ? realEnd : endOf(tree);
    const until = Number.isFinite(ended) ? ended : nowMs;
    const job = {
      pid: main.pid,
      name: main.name,
      cmd: main.cmd,
      startedAt: main.startedAt,
      runSec: Number.isFinite(started) ? Math.max(0, Math.round((until - started) / 1000)) : null,
      running,
      exitCode: Number.isInteger(main.exitCode) ? main.exitCode : null,
      endedAt: running ? null : (main.endedAt ?? null),
      processes: tree.length,
      ...(root.wrapper ? { shellPid: root.pid } : {}),
    };
    if (running) {
      const rate = cpuRate(tree);
      job.cpuSec = Math.round(rate.cpuMs / 100) / 10;
      if (rate.perMin !== null) {
        job.cpuActive = rate.usedMs > 0;
        job.sampleSec = Math.round((rate.toMs - rate.fromMs) / 1000);
      }
      if (isDevServerJob(tree)) job.devServer = true;
    }
    return job;
  });
  const servers = list.filter((j) => j.devServer).length;
  return { jobs: list.slice(0, JOBS_MAX), ...(list.length > JOBS_MAX ? { jobsMore: list.length - JOBS_MAX } : {}), ...(servers ? { devServersRunning: servers } : {}) };
}
