import { mkdirSync, writeFileSync, existsSync, chmodSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { botTokenPath, t3BaseDir } from "./paths.js";
import { verifyToken } from "./t3-client.js";
import { parseTokenFileText, pickTokenFromOutput } from "./token-file.js";

/**
 * Restrict a secret file to the current user. Returns whether that worked (icacls exit code on
 * Windows). The account is named with its domain first (an Azure AD or domain account may not
 * resolve by its bare name), then bare.
 */
export function secureSecretFile(filePath, deps = {}) {
  if (process.platform === "win32") {
    const spawn = deps.spawnSync ?? spawnSync;
    const env = deps.env ?? process.env;
    const user = env.USERNAME || userInfo().username;
    const accounts = env.USERDOMAIN ? [`${env.USERDOMAIN}\\${user}`, user] : [user];
    return accounts.some((account) => spawn("icacls", [filePath, "/inheritance:r", "/grant:r", `${account}:F`], { stdio: "ignore" })?.status === 0);
  }
  try {
    chmodSync(filePath, 0o600);
    return true;
  } catch {
    return false; // e.g. a filesystem without permissions
  }
}

export async function ensureBotToken(botName, deps = {}) {
  const tokenPath = deps.tokenPath ?? botTokenPath(botName);
  let replacedCorrupt = false;
  if (existsSync(tokenPath)) {
    const read = deps.readFileSync ?? readFileSync;
    // A corrupted file (e.g. log lines captured at issue time) is replaced, never sent as a header.
    const existing = parseTokenFileText(read(tokenPath, "utf8"));
    if (existing && (await verifyToken(existing, deps))) {
      return { tokenPath, created: false, skipped: true };
    }
    replacedCorrupt = !existing;
  }

  mkdirSync(path.dirname(tokenPath), { recursive: true });
  const baseDir = t3BaseDir();
  const spawn = deps.spawnSync ?? spawnSync;
  const result = spawn(
    "npx",
    [
      "t3@latest",
      "auth",
      "session",
      "issue",
      "--base-dir",
      baseDir,
      "--token-only",
      "--label",
      botName,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" },
  );
  if (result.status !== 0) {
    const err = (result.stderr || result.stdout || "").trim();
    throw new Error(`t3 auth session issue failed: ${err.slice(0, 300)}`);
  }
  const token = pickTokenFromOutput(result.stdout);
  writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", flag: "w" });
  secureSecretFile(tokenPath, deps);
  return { tokenPath, created: true, skipped: false, ...(replacedCorrupt ? { replacedCorrupt } : {}) };
}
