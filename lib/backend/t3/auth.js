import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { dataDir, sharedTokenPath } from "../../paths.js";
import { parseTokenFileText, readTokenFile } from "./token-file.js";
import { mintAndStore, readKeyExpiry, verifyKeyBounded, withKeyLock, writeTokenFile } from "./renew.js";

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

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
    if (!token || !(await verifyKeyBounded(token, deps))) continue;
    // Another command may have migrated (or `auth` minted) meanwhile: keep that one.
    if (existsSync(tokenPath)) return { token: readTokenFile(tokenPath, deps), tokenPath, raced: true };
    writeTokenFile(tokenPath, token, deps);
    return { token, tokenPath, adoptedFrom: name };
  }
  return null;
}

/**
 * `auth`: make sure the shared T3 API key exists and T3 accepts it. Reuses the key file when it does;
 * else adopts a per-bot key from before the key was shared (see adoptLegacyToken); else mints one
 * (renew.js: verified before it is stored). Runs under the key lock, so it never races a renewal, and
 * finishes a renewal that was cut short first (`warnings` says so). Revokes nothing: a key it replaces
 * is refused or unreadable already. The key is never in the result; `expiresAt` is when the key in use
 * expires (null when T3 and the key don't say).
 */
export async function ensureSharedToken(deps = {}) {
  const tokenPath = deps.tokenPath ?? sharedTokenPath();
  const expiry = async (token) => ({ expiresAt: iso((await readKeyExpiry(token, { ...deps, tokenPath })).expiresAt) });
  return withKeyLock(
    tokenPath,
    async (recovered) => {
      const noted = (warnings) => (warnings.length ? { warnings } : {});
      let replacedCorrupt = false;
      let refused = false;
      if (existsSync(tokenPath)) {
        const read = deps.readFileSync ?? readFileSync;
        // A corrupted file (e.g. log lines captured at issue time) is replaced, never sent as a header.
        const existing = parseTokenFileText(read(tokenPath, "utf8"));
        if (existing && (await verifyKeyBounded(existing, deps))) {
          return { tokenPath, created: false, skipped: true, ...(await expiry(existing)), ...noted(recovered) };
        }
        replacedCorrupt = !existing;
        refused = Boolean(existing);
      } else {
        const adopted = await adoptLegacyToken({ ...deps, tokenPath });
        if (adopted) {
          return {
            tokenPath,
            created: false,
            skipped: true,
            ...(adopted.adoptedFrom ? { adoptedFrom: adopted.adoptedFrom } : {}),
            ...(await expiry(adopted.token)),
            ...noted(recovered),
          };
        }
      }
      const { expiresAt, warnings } = await mintAndStore({ tokenPath }, deps);
      return {
        tokenPath,
        created: true,
        skipped: false,
        ...(replacedCorrupt ? { replacedCorrupt } : {}),
        ...(refused ? { replacedRefused: true } : {}),
        expiresAt: iso(expiresAt),
        ...noted([...recovered, ...warnings]),
      };
    },
    deps,
  );
}
