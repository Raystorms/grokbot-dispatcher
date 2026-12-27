import path from "node:path";

/** How PowerShell is started on Windows (the job helpers, lib/worktree/jobs/*-win.js, and `stats`). */

/** 64-bit Windows PowerShell (a 32-bit one can't read a 64-bit process's PEB). */
export function powershellPath(env = process.env) {
  const root = env.SystemRoot || env.windir || "C:\\Windows";
  const dir = process.arch === "ia32" && env.PROCESSOR_ARCHITEW6432 ? "Sysnative" : "System32";
  return path.win32.join(root, dir, "WindowsPowerShell", "v1.0", "powershell.exe");
}

const encode = (script) => Buffer.from(script, "utf16le").toString("base64");
/** Arguments that run `script` in a fresh, profile-less PowerShell. */
export const psArgs = (script) => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encode(script)];
