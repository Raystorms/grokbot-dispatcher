import { readFileSync } from "node:fs";

// T3 session tokens are base64url segments joined by dots (e.g. "<payload>.<signature>").
// Anything with whitespace, colons, brackets, etc. is log noise, not a token.
const TOKEN_RE = /^[A-Za-z0-9_-]{16,}(\.[A-Za-z0-9_-]{16,}){1,2}$/;

export function isTokenLike(value) {
  return typeof value === "string" && TOKEN_RE.test(value);
}

/**
 * Pick the session token out of `t3 auth session issue --token-only` output.
 * T3 may interleave server log lines (e.g. "INFO ... Removed expired attachment uploads");
 * those are ignored. Never includes the raw output in errors since it may hold a secret.
 */
export function pickTokenFromOutput(output) {
  const lines = String(output ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const candidates = lines.filter(isTokenLike);
  if (candidates.length === 0) {
    throw new Error(
      `t3 auth session issue printed no session token (${lines.length} non-empty line(s), none token-shaped)`,
    );
  }
  if (new Set(candidates).size > 1) {
    throw new Error(
      `t3 auth session issue printed ${candidates.length} token-shaped lines; refusing to guess which is the token`,
    );
  }
  return candidates[0];
}

/** Parse a token file's text. Returns the token, or null if the content isn't a single clean token. */
export function parseTokenFileText(text) {
  const trimmed = String(text ?? "").trim();
  return isTokenLike(trimmed) ? trimmed : null;
}

export function corruptTokenError(botName, tokenPath) {
  return new Error(
    `Token file for bot "${botName}" is corrupted (not a single valid token): ${tokenPath}. ` +
      `Delete it and run: grokbot-dispatcher auth --bot ${botName}`,
  );
}

/** Read and validate a bot token file. Throws a clear error (without the file contents) if malformed. */
export function readBotTokenFile(botName, tokenPath, deps = {}) {
  const read = deps.readFileSync ?? readFileSync;
  const token = parseTokenFileText(read(tokenPath, "utf8"));
  if (!token) throw corruptTokenError(botName, tokenPath);
  return token;
}
