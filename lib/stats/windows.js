import path from "node:path";
import { combineBatteries } from "./battery.js";
import { diskEntry, readSystemDrive } from "./disks.js";
import { probe } from "./probe.js";

/** PowerShell's cold start alone can take a second, so its one run gets more than the other probes. */
const POWERSHELL_TIMEOUT_MS = 1700;

/**
 * Drives and batteries in one PowerShell run (its start is the slow part). One `kind|…` line each; the drives come
 * first, so they are still read when the battery query hangs. Network and CD drives are left out, and asked nothing.
 */
const SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "[IO.DriveInfo]::GetDrives() | Where-Object { ($_.DriveType -eq 'Fixed' -or $_.DriveType -eq 'Removable') -and $_.IsReady } | ForEach-Object { 'disk|{0}|{1}|{2}' -f $_.Name, $_.TotalSize, $_.AvailableFreeSpace }",
  "Get-CimInstance Win32_Battery | ForEach-Object { 'battery|{0}|{1}' -f $_.EstimatedChargeRemaining, $_.BatteryStatus }",
].join("; ");

/** Win32_Battery.BatteryStatus: 2 is "on AC, maybe not charging", so it says nothing about charging. */
function batteryState(status) {
  if ([1, 4, 5].includes(status)) return { state: "discharging", powerSource: "battery" };
  if (status === 3) return { state: "full", powerSource: "ac" };
  if (status >= 6 && status <= 9) return { state: "charging", powerSource: "ac" };
  return { state: null, powerSource: status === 2 ? "ac" : null };
}

/** The script's output as `{ disks, battery }`; a line cut short or of another kind is skipped. */
export function parseWindowsProbe(text) {
  const disks = [];
  const batteries = [];
  for (const line of text.split(/\r?\n/)) {
    const fields = line.trim().split("|");
    if (fields[0] === "disk" && fields.length === 4 && fields[2] && fields[3]) {
      const volume = diskEntry(fields[1].replace(/\\$/, ""), Number(fields[2]), Number(fields[3]));
      if (volume) disks.push(volume);
    } else if (fields[0] === "battery" && fields.length === 3 && fields[1] && fields[2]) {
      batteries.push({ percent: Number(fields[1]), ...batteryState(Number(fields[2])) });
    }
  }
  return { disks, battery: combineBatteries(batteries) };
}

/** Windows' `{ disks, battery }`. Without a drive list, the system drive is still read directly. */
export async function readWindows(deps = {}) {
  const root = (deps.env ?? process.env).SystemRoot ?? "C:\\Windows";
  // By full path: a `powershell` in the current folder or earlier on PATH is never run.
  const powershell = path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const args = ["-NoProfile", "-NonInteractive", "-Command", SCRIPT];
  const result = await (deps.probe ?? probe)(powershell, args, { timeoutMs: POWERSHELL_TIMEOUT_MS });
  const found = parseWindowsProbe(result.stdout);
  return found.disks.length ? found : { ...found, disks: await readSystemDrive(deps) };
}
