import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { redactStrict } from "./output.js";
import { envValue } from "./env.js";
import { cutText } from "./wake-result.js";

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
const SAME_PROCESS_MS = 2_000;
const SCAN_TIMEOUT_MS = 30_000;

const SHELLS = new Set(["bash.exe", "sh.exe", "zsh.exe", "dash.exe", "cmd.exe", "powershell.exe", "pwsh.exe", "bash", "sh", "zsh", "dash"]);
const CONSOLE_HOSTS = new Set(["conhost.exe", "openconsole.exe"]);
/** The watcher, started from the current entry script or the legacy `t3bot` one. */
const WATCHER_CMD_RE = /(?:grokbot-dispatcher|t3bot)\.mjs["']?\s+watch\s+--run\b/i;
const T3_NAME_RE = /^t3 code\b/i;
/** Codex runs commands from its app server, and on Windows possibly from its sandbox service. */
const CODEX_NAME_RE = /^codex[\w-]*\.exe$/i;

/**
 * The cap in ms: `GROKBOT_DISPATCHER_JOB_HOLD_MINUTES` (env; legacy `T3BOT_JOB_HOLD_MINUTES`) wins over `jobHoldMinutes` in notify.json, else
 * DEFAULT_JOB_HOLD_MS. Clamped to 1 minute … 24 hours; anything unusable means the default.
 */
export function resolveJobHoldMs({ env = {}, config } = {}) {
  for (const raw of [envValue("JOB_HOLD_MINUTES", env), config?.jobHoldMinutes]) {
    if (raw === undefined || raw === null || String(raw).trim() === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) continue;
    return Math.round(Math.min(JOB_HOLD_MAX_MINUTES, Math.max(JOB_HOLD_MIN_MINUTES, n)) * 60_000);
  }
  return DEFAULT_JOB_HOLD_MS;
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

/** What a hold keeps per process (redacted: the state file and the wake both carry it). */
export function jobRecord(p) {
  return {
    pid: p.pid,
    rootPid: p.rootPid ?? p.pid,
    name: String(p.name ?? "").slice(0, JOB_NAME_MAX),
    cmd: cleanCmd(p.cmd),
    startedAt: new Date(p.createdMs).toISOString(),
    cpuMs: Number.isFinite(p.cpuMs) ? p.cpuMs : 0,
    ...(p.wrapper ? { wrapper: true } : {}),
  };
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
 * The jobs block of a wake: one entry per job (process tree), at most JOBS_MAX. Each has its root
 * process's pid, name, command line, start time and run time; whether any process of the tree still
 * runs; the root's exit code when known; and for a running tree its CPU time and whether that grew
 * between the last two samples (a cheap "still doing something").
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
      const live = tree.filter((r) => !r.endedAt);
      const cpu = live.reduce((s, r) => s + (Number.isFinite(r.cpuMs) ? r.cpuMs : 0), 0);
      const prev = live.reduce((s, r) => s + (Number.isFinite(r.prevCpuMs) ? r.prevCpuMs : Number.isFinite(r.cpuMs) ? r.cpuMs : 0), 0);
      const from = Math.min(...live.map((r) => Date.parse(r.prevSampledAt ?? "")).filter(Number.isFinite));
      const to = Math.max(...live.map((r) => Date.parse(r.sampledAt ?? "")).filter(Number.isFinite));
      job.cpuSec = Math.round(cpu / 100) / 10;
      if (Number.isFinite(from) && Number.isFinite(to) && to > from) {
        job.cpuActive = cpu > prev;
        job.sampleSec = Math.round((to - from) / 1000);
      }
    }
    return job;
  });
  return { jobs: list.slice(0, JOBS_MAX), ...(list.length > JOBS_MAX ? { jobsMore: list.length - JOBS_MAX } : {}) };
}

const CWD_READER = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class T3BotProcCwd {
  [StructLayout(LayoutKind.Sequential)]
  struct PBI { public IntPtr R1; public IntPtr Peb; public IntPtr R2a; public IntPtr R2b; public IntPtr Pid; public IntPtr R3; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, ref PBI p, int l, out int r);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int a, bool i, int p);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr a, byte[] b, IntPtr s, out IntPtr r);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool IsWow64Process(IntPtr h, out bool w);
  static bool Read(IntPtr h, IntPtr a, byte[] b) { IntPtr r; return ReadProcessMemory(h, a, b, (IntPtr)b.Length, out r) && (long)r == b.Length; }
  public static string Get(int pid) {
    if (IntPtr.Size != 8) return null;
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      bool wow; if (IsWow64Process(h, out wow) && wow) return null;
      PBI p = new PBI(); int r;
      if (NtQueryInformationProcess(h, 0, ref p, Marshal.SizeOf(p), out r) != 0 || p.Peb == IntPtr.Zero) return null;
      byte[] b8 = new byte[8];
      if (!Read(h, p.Peb + 0x20, b8)) return null;
      IntPtr pp = (IntPtr)BitConverter.ToInt64(b8, 0);
      byte[] us = new byte[16];
      if (!Read(h, pp + 0x38, us)) return null;
      int len = BitConverter.ToUInt16(us, 0);
      if (len <= 0 || len > 8192) return null;
      byte[] s = new byte[len];
      if (!Read(h, (IntPtr)BitConverter.ToInt64(us, 8), s)) return null;
      return Encoding.Unicode.GetString(s);
    } catch { return null; } finally { CloseHandle(h); }
  }
}
'@
`;

const SCAN_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
${CWD_READER}
# Windows PowerShell 5.1's ConvertTo-Json leaves some control characters unescaped: blank them.
function Clean($s) { if ($null -eq $s) { $null } else { [regex]::Replace([string]$s, '[\\x00-\\x1f\\x7f]', ' ') } }
# A failed query must fail the scan: an empty list would read as every job having exited.
try { $procs = @(Get-CimInstance Win32_Process -ErrorAction Stop) } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 3 }
if ($procs.Count -eq 0) { [Console]::Error.WriteLine('empty process list'); exit 3 }
$rows = foreach ($p in $procs) {
  [pscustomobject]@{
    pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = (Clean $p.Name); exe = (Clean $p.ExecutablePath); cmd = (Clean $p.CommandLine)
    created = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { $null }
    cpuMs = [int64](([double]$p.KernelModeTime + [double]$p.UserModeTime) / 10000)
    cwd = (Clean ([T3BotProcCwd]::Get([int]$p.ProcessId)))
  }
}
[Console]::Out.Write((ConvertTo-Json -InputObject @($rows) -Compress -Depth 2))
`;

/** 64-bit Windows PowerShell (a 32-bit one can't read a 64-bit process's PEB). */
function powershellPath(env = process.env) {
  const root = env.SystemRoot || env.windir || "C:\\Windows";
  const dir = process.arch === "ia32" && env.PROCESSOR_ARCHITEW6432 ? "Sysnative" : "System32";
  return path.win32.join(root, dir, "WindowsPowerShell", "v1.0", "powershell.exe");
}

const encode = (script) => Buffer.from(script, "utf16le").toString("base64");
const psArgs = (script) => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encode(script)];

/** Parsed scan output; rows without a pid or creation time are dropped. */
export function parseProcessList(text) {
  // Belt and braces: a raw control character in a string makes the whole list unreadable.
  // eslint-disable-next-line no-control-regex
  const data = JSON.parse(String(text ?? "").replace(/[\u0000-\u001f]/g, " ").trim() || "[]");
  const rows = Array.isArray(data) ? data : [data];
  const out = [];
  for (const r of rows) {
    const pid = Number(r?.pid);
    const createdMs = Date.parse(r?.created ?? "");
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(createdMs)) continue;
    out.push({
      pid,
      ppid: Number(r.ppid) || 0,
      name: typeof r.name === "string" ? r.name : "",
      exe: typeof r.exe === "string" ? r.exe : "",
      cmd: typeof r.cmd === "string" ? r.cmd : "",
      cwd: typeof r.cwd === "string" ? r.cwd : "",
      createdMs,
      cpuMs: Number.isFinite(Number(r.cpuMs)) ? Number(r.cpuMs) : 0,
    });
  }
  return out;
}

/**
 * Every process with its parent, command line, creation time, CPU time and working directory, or
 * null where that can't be read (not Windows). Rejects on a failed or timed-out scan. Takes ~2 s.
 */
export function listProcesses(deps = {}) {
  if ((deps.platform ?? process.platform) !== "win32") return Promise.resolve(null);
  const run = deps.execFile ?? execFile;
  return new Promise((resolve, reject) => {
    run(
      powershellPath(),
      psArgs(SCAN_SCRIPT),
      { timeout: deps.timeoutMs ?? SCAN_TIMEOUT_MS, windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, cwd: tmpdir() },
      (err, stdout) => {
        if (err) return reject(new Error(`process scan failed: ${err.message ?? err}`));
        try {
          const list = parseProcessList(stdout);
          // A real process table is never empty (this process is in it): an empty one is a failed read.
          if (!list.length) return reject(new Error("process scan returned no processes"));
          resolve(list);
        } catch (e) {
          reject(new Error(`process scan output unreadable: ${e?.message ?? e}`));
        }
      },
    );
  });
}

function exitWatchScript(spec, parentPid) {
  const json = JSON.stringify(spec).replace(/'/g, "''");
  return `$ErrorActionPreference = 'Stop'
function Emit($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)); [Console]::Out.Flush() }
$w = New-Object System.Collections.ArrayList
foreach ($s in @('${json}' | ConvertFrom-Json)) {
  try { $p = [System.Diagnostics.Process]::GetProcessById([int]$s.pid) } catch { Emit @{ pid = [int]$s.pid; gone = $true }; continue }
  try {
    $st = $p.StartTime.ToUniversalTime()
    $want = [DateTimeOffset]::Parse([string]$s.startedAt).UtcDateTime
    if ([Math]::Abs(($st - $want).TotalMilliseconds) -gt ${SAME_PROCESS_MS}) { Emit @{ pid = [int]$s.pid; gone = $true }; continue }
    $null = $p.Handle
    [void]$w.Add($p)
  } catch { Emit @{ pid = [int]$s.pid; unwatched = $true } }
}
while ($w.Count -gt 0) {
  foreach ($p in @($w)) {
    if ($p.HasExited) {
      $code = $null; try { $code = $p.ExitCode } catch {}
      $end = $null; try { $end = $p.ExitTime.ToUniversalTime().ToString('o') } catch {}
      Emit @{ pid = $p.Id; exitCode = $code; endedAt = $end }
      $w.Remove($p)
    }
  }
  if ($w.Count -eq 0) { break }
  if (-not (Get-Process -Id ${Number(parentPid)} -ErrorAction SilentlyContinue)) { exit }
  Start-Sleep -Milliseconds 1000
}
`;
}

/**
 * Wait for job processes to exit, with their exit codes: a helper PowerShell holds a handle to each
 * (checked against its start time, so a reused pid is not mistaken for the job) and prints a line
 * per exit. It exits when they all have, or when the watcher is gone. Events: `{ pid, exitCode,
 * endedAt }`, `{ pid, gone: true }` (already gone or replaced), `{ pid, unwatched: true }` (no
 * access; the periodic re-scan covers it). Returns null where it can't run.
 * @param {{ pid: number, startedAt: string }[]} recs
 * @param {(event: object) => void} onEvent
 */
export function watchJobExits(recs, onEvent, deps = {}) {
  if ((deps.platform ?? process.platform) !== "win32" || !recs.length) return null;
  const spawnImpl = deps.spawn ?? spawn;
  const spec = recs.map((r) => ({ pid: r.pid, startedAt: r.startedAt }));
  let child;
  try {
    child = spawnImpl(powershellPath(), psArgs(exitWatchScript(spec, process.pid)), {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      cwd: tmpdir(),
    });
  } catch {
    return null;
  }
  let buf = "";
  child.stdout?.setEncoding?.("utf8");
  child.stdout?.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        onEvent(JSON.parse(line));
      } catch {
        /* not ours */
      }
    }
  });
  child.on("error", () => {});
  return {
    pid: child.pid,
    stop: () => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    },
  };
}
