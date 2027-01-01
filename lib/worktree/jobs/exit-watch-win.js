import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { SAME_PROCESS_MS } from "./index.js";
import { powershellPath, psArgs } from "../../powershell-win.js";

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
    Emit @{ pid = $p.Id; watching = $true }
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
 * per exit. It exits when they all have, or when the watcher is gone. Events: `{ pid, watching: true }`
 * (its handle is held), `{ pid, exitCode, endedAt }`, `{ pid, gone: true }` (already gone or replaced),
 * `{ pid, unwatched: true }` (no access; the periodic re-scan covers it). Returns null where it can't run.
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
