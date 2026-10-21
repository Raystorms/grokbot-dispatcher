import { mkdirSync, writeFileSync, existsSync, chmodSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { botTokenPath, t3BaseDir } from "./paths.js";
import { verifyToken } from "./t3-client.js";

export function secureSecretFile(filePath, deps = {}) {
  if (process.platform === "win32") {
    const spawn = deps.spawnSync ?? spawnSync;
    spawn("icacls", [filePath, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:F`], {
      stdio: "ignore",
    });
  } else {
    chmodSync(filePath, 0o600);
  }
}

export async function ensureBotToken(botName, deps = {}) {
  const tokenPath = botTokenPath(botName);
  if (existsSync(tokenPath)) {
    const read = deps.readFileSync ?? readFileSync;
    const existing = read(tokenPath, "utf8").trim();
    if (existing && (await verifyToken(existing, deps))) {
      return { tokenPath, created: false, skipped: true };
    }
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
  const token = (result.stdout || "").trim();
  if (!token) {
    throw new Error("t3 auth session issue returned empty token");
  }
  writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", flag: "w" });
  secureSecretFile(tokenPath, deps);
  return { tokenPath, created: true, skipped: false };
}
