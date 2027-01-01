import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { powershellPath, psArgs } from "../../powershell-win.js";

/**
 * The Windows process scan behind job holds (lib/worktree/jobs/index.js): command lines from WMI,
 * each process's working directory read from its PEB.
 */

const SCAN_TIMEOUT_MS = 30_000;

const CWD_READER = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class GdProcCwd {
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
    cwd = (Clean ([GdProcCwd]::Get([int]$p.ProcessId)))
  }
}
[Console]::Out.Write((ConvertTo-Json -InputObject @($rows) -Compress -Depth 2))
`;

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
