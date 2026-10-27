import { existsSync } from "node:fs";
import { sharedTokenPath } from "./paths.js";
import { adoptLegacyToken } from "./auth.js";
import { readTokenFile } from "./token-file.js";

/**
 * The shared T3 API key every bot uses (bots are told apart by --bot and their files, not by the key).
 * Read from its file; when there is none yet, a per-bot key from before the key was shared is adopted
 * (copied, the old files stay). Per-bot files are never read once the shared key file exists.
 */
export async function resolveToken(deps = {}) {
  const tokenPath = deps.tokenPath ?? sharedTokenPath();
  if (existsSync(tokenPath)) return { token: readTokenFile(tokenPath, deps), tokenPath };
  const adopted = await adoptLegacyToken({ ...deps, tokenPath });
  if (adopted) return { token: adopted.token, tokenPath };
  // Adoption lost a race to another command (or `auth`): read what it wrote.
  if (existsSync(tokenPath)) return { token: readTokenFile(tokenPath, deps), tokenPath };
  throw new Error(`No T3 API key at ${tokenPath}; run: grokbot-dispatcher auth`);
}
