import { mkdirSync, existsSync, chmodSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { dataDir, sharedTokenPath, t3BaseDir } from "../../paths.js";
import { writeAtomic } from "../../json-store.js";
import { verifyToken } from "./client.js";
import { parseTokenFileText, pickTokenFromOutput, readTokenFile } from "../../token-file.js";

/** The label the shared key is minted with (shown by `t3 auth session list`). */
export const SHARED_TOKEN_LABEL = "grokbot-dispatcher";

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

/** Write the key file whole (temp file renamed over it), user-only. */
function writeTokenFile(tokenPath, token, deps) {
  mkdirSync(path.dirname(tokenPath), { recursive: true });
  writeAtomic(tokenPath, `${token}\n`, { mode: 0o600, beforeRename: (tmp) => secureSecretFile(tmp, deps) });
}

/**
 * Migration from per-bot keys (`<data>/<bot>.token`, before one key was shared): the first one, by
 * file name, that is a clean token and that T3 accepts is copied to the shared key file. The old files
 * are left as they are. Returns { token, tokenPath, adoptedFrom }; { token, tokenPath, raced: true } when
 * another command (or `auth`) wrote the shared key meanwhile (that one is kept); null when none qualifies.
 */
export async function adoptLegacyToken(deps = {}) {
  const tokenPath = deps.tokenPath ?? sharedTokenPath();
  const dir = deps.legacyDir ?? dataDir();
  if (!existsSync(dir)) return null;
  const read = deps.readFileSync ?? readFileSync;
  const list = deps.readdirSync ?? readdirSync;
  const shared = path.basename(tokenPath);
  const names = list(dir).filter((n) => n.endsWith(".token") && n !== shared).sort();
  for (const name of names) {
    let text;
    try {
      text = read(path.join(dir, name), "utf8");
    } catch {
      continue;
    }
    // Skip corrupted files: sending one would throw an invalid-header error.
    const token = parseTokenFileText(text);
    if (!token || !(await verifyToken(token, deps))) continue;
    // Another command may have migrated (or `auth` minted) meanwhile: keep that one.
    if (existsSync(tokenPath)) return { token: readTokenFile(tokenPath, deps), tokenPath, raced: true };
    writeTokenFile(tokenPath, token, deps);
    return { token, tokenPath, adoptedFrom: name };
  }
  return null;
}

/**
 * `auth`: make sure the shared T3 API key exists and T3 accepts it. Reuses the key file when it does;
 * else adopts a per-bot key from before the key was shared (see adoptLegacyToken); else mints one.
 * Never revokes or deletes a key. The key itself is never returned in the result.
 */
export async function ensureSharedToken(deps = {}) {
  const tokenPath = deps.tokenPath ?? sharedTokenPath();
  let replacedCorrupt = false;
  let refused = false;
  if (existsSync(tokenPath)) {
    const read = deps.readFileSync ?? readFileSync;
    // A corrupted file (e.g. log lines captured at issue time) is replaced, never sent as a header.
    const existing = parseTokenFileText(read(tokenPath, "utf8"));
    if (existing && (await verifyToken(existing, deps))) {
      return { tokenPath, created: false, skipped: true };
    }
    replacedCorrupt = !existing;
    refused = Boolean(existing);
  } else {
    const adopted = await adoptLegacyToken({ ...deps, tokenPath });
    if (adopted) {
      return { tokenPath, created: false, skipped: true, ...(adopted.adoptedFrom ? { adoptedFrom: adopted.adoptedFrom } : {}) };
    }
  }

  const spawn = deps.spawnSync ?? spawnSync;
  const result = spawn(
    "npx",
    [
      "t3@latest",
      "auth",
      "session",
      "issue",
      "--base-dir",
      t3BaseDir(),
      "--token-only",
      "--label",
      SHARED_TOKEN_LABEL,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" },
  );
  if (result.status !== 0) {
    const err = (result.stderr || result.stdout || "").trim();
    throw new Error(`t3 auth session issue failed: ${err.slice(0, 300)}`);
  }
  const token = pickTokenFromOutput(result.stdout);
  writeTokenFile(tokenPath, token, deps);
  return {
    tokenPath,
    created: true,
    skipped: false,
    ...(replacedCorrupt ? { replacedCorrupt } : {}),
    ...(refused ? { replacedRefused: true } : {}),
  };
}
