import { homedir } from "node:os";
import path from "node:path";

/** Expand leading ~ on Unix and Windows (%USERPROFILE% / homedir). */
export function expandHome(input) {
  if (!input || typeof input !== "string") return input;
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(homedir(), input.slice(2));
  }
  return input;
}

export function t3BaseDir() {
  return path.join(homedir(), ".t3");
}

export function t3UserdataDir() {
  return path.join(t3BaseDir(), "userdata");
}

export function botTokenPath(botName) {
  return path.join(t3BaseDir(), "bots", `${botName}.token`);
}

export function botThreadLogPath(botName) {
  return path.join(t3BaseDir(), "bots", `${botName}.threads.json`);
}

export function botWorktreeClaimsPath(botName) {
  return path.join(t3BaseDir(), "bots", `${botName}.worktree-claims.json`);
}

export function providerCachePath(instanceId) {
  return path.join(t3BaseDir(), "caches", `${instanceId}.json`);
}

export function cachesDir() {
  return path.join(t3BaseDir(), "caches");
}
