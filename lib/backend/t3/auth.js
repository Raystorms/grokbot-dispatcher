import { mkdirSync, existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { dataDir, sharedTokenPath, t3BaseDir } from "../../paths.js";
import { writeAtomic } from "../../json-store.js";
import { secureSecretFile } from "../../secret-file.js";
import { verifyToken } from "./client.js";
import { parseTokenFileText, pickTokenFromOutput, readTokenFile } from "../../token-file.js";
import { t3CliLaunch } from "./cli-launch.js";

/** The label the shared key is minted with (shown by `t3 auth session list`). */
export const SHARED_TOKEN_LABEL = "grokbot-dispatcher";

/** Write the key file whole (temp file renamed over it), user-only. */
function writeTokenFile(tokenPath, token, deps) {
  mkdirSync(path.dirname(tokenPath), { recursive: true });
  writeAtomic(tokenPath, `${token}\n`, { mode: 0o600, beforeRename: (tmp) => secureSecretFile(tmp, deps) });
}

const ISSUE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Run `t3 auth session issue` without a shell. Returns { status, stdout, stderr, error }.
 * stdout may contain a token — never include it in error messages.
 */
function runIssue(deps = {}) {
  const { cmd, args, windowsVerbatimArguments } = t3CliLaunch(
    ["auth", "session", "issue", "--base-dir", (deps.t3BaseDir ?? t3BaseDir)(), "--token-only", "--label", SHARED_TOKEN_LABEL],
    deps,
  );
  const spawnFn = deps.spawn ?? nodeSpawn;
  const isWin = (deps.platform ?? process.platform) === "win32";
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawnFn(cmd, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(isWin ? {} : { detached: true }),
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments } : {}),
      });
    } catch (error) {
      resolve({ status: null, stdout: "", stderr: "", error });
      return;
    }
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => { stdout += chunk; });
    proc.stderr.on("data", (chunk) => { stderr += chunk; });
    const killFn = deps.killProcess ?? process.kill.bind(process);
    const timer = setTimeout(() => {
      try {
        if (!isWin && proc.pid != null) {
          killFn(-proc.pid, "SIGTERM");
        } else {
          proc.kill();
        }
      } catch { /* ignore */ }
      resolve({ status: null, stdout, stderr, error: new Error("t3 auth session issue timed out") });
    }, deps.issueTimeoutMs ?? ISSUE_TIMEOUT_MS);
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr, error: null });
    });
    proc.on("error", (error) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr, error });
    });
  });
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

  const result = await runIssue(deps);
  if (result.status !== 0) {
    // Never include stdout — it may contain a token.
    const detail = result.error
      ? result.error.message
      : (result.stderr || "").trim().slice(0, 300) || `exited with status ${result.status}`;
    throw new Error(`t3 auth session issue failed: ${detail}`);
  }
  const token = pickTokenFromOutput(result.stdout);
  if (!(await verifyToken(token, deps))) {
    throw new Error(
      "T3 refused the newly minted key; the T3 server may not be running or the base-dir may be wrong. " +
        "Run: grokbot-dispatcher auth",
    );
  }
  writeTokenFile(tokenPath, token, deps);
  return {
    tokenPath,
    created: true,
    skipped: false,
    ...(replacedCorrupt ? { replacedCorrupt } : {}),
    ...(refused ? { replacedRefused: true } : {}),
  };
}
