import { chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";

/**
 * Makes a file holding a secret (the T3 key, `notify.json`) readable and writable by the current user only:
 * `icacls` on Windows, mode 0600 elsewhere. Throws when it can't.
 */
export function secureSecretFile(filePath, deps = {}) {
  if (process.platform === "win32") {
    const spawn = deps.spawnSync ?? spawnSync;
    // `/reset` first drops the explicit entries a new file can get (with no inheritable entries on the
    // folder, Windows gives it the token's default DACL: SYSTEM, Administrators, ...), which
    // `/inheritance:r` alone leaves; then only the current user is granted access.
    for (const args of [["/reset"], ["/inheritance:r", "/grant:r", `${process.env.USERNAME}:F`]]) {
      const result = spawn("icacls", [filePath, ...args], { stdio: "ignore" });
      if (result.status !== 0) {
        const detail = result.error ? result.error.message : `exit ${result.status ?? "unknown"}`;
        throw new Error(`icacls failed to set restrictive ACL on ${filePath} (${detail})`);
      }
    }
  } else {
    chmodSync(filePath, 0o600);
  }
}
