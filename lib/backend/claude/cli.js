import { spawn } from "node:child_process";
import { envValue, withoutCallingT3Thread } from "../../env.js";
import { redactedError, redactSecrets } from "../../redact.js";
import { codedError } from "../../coded-error.js";

/**
 * Running the `claude` binary (Claude Code's CLI) for the claude backend: always without a shell, with stdin
 * closed and the output capped. `GROKBOT_DISPATCHER_CLAUDE_BIN` names another binary (a full path; tests: a
 * fake CLI); left out, `claude` is looked up on PATH (on Windows that finds `claude.exe`, the native
 * installer's binary; an npm `claude.cmd` needs the variable pointing at a real executable).
 */

/** What a `claude` command may print before it is cut off (agents --json lists every session). */
export const CLI_OUTPUT_MAX = 4 * 1024 * 1024;
/** A command that hangs this long is given up on (a first `--bg` starts the background service). */
export const CLI_TIMEOUT_MS = 150_000;

/**
 * Variables the CLI sets in a session's environment: inherited by a `claude` started from inside a session
 * (a bot running in Claude Code), they make the new process act as part of that session (a nested session
 * can hide itself from `--resume`). Every `CLAUDE*` variable is dropped except the user's own configuration,
 * which the new session must keep: the config folder, the provider (Bedrock, Vertex), a long-lived sign-in
 * token and, on Windows, where Git Bash is.
 */
const KEEP = new Set([
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_GIT_BASH_PATH",
]);

/**
 * `env` without the inherited CLAUDE* variables (lib/backend/claude/cli.js KEEP excepted), and without the T3 thread
 * that ran the launch (withoutCallingT3Thread).
 */
export function claudeEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(withoutCallingT3Thread(env))) {
    if (/^CLAUDE/i.test(k) && !KEEP.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

/** The binary to run. */
export function claudeBin(env = process.env) {
  const named = envValue("CLAUDE_BIN", env);
  return typeof named === "string" && named.trim() ? named.trim() : "claude";
}

/**
 * Run `claude <args>` in `cwd`, wait for it to exit and return what it printed. Never throws for a non-zero
 * exit (the caller reads `code` and the text); throws code "not-installed" when the binary can't be started.
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, env?: object, spawn?: Function }} [opts]
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string, timedOut: boolean, truncated: boolean }>}
 */
export function runClaude(args, { cwd, timeoutMs = CLI_TIMEOUT_MS, env = process.env, spawn: spawnFn = spawn } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(claudeBin(env), args, { cwd, env: claudeEnv(env), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      reject(notInstalled(e));
      return;
    }
    const out = [];
    const err = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;
    const take = (list) => (chunk) => {
      if (size >= CLI_OUTPUT_MAX) {
        truncated = true;
        return;
      }
      const room = CLI_OUTPUT_MAX - size;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (part.length < chunk.length) truncated = true;
      size += part.length;
      list.push(part);
    };
    child.stdout?.on("data", take(out));
    child.stderr?.on("data", take(err));
    // Resolves to a fallback (the output so far) rather than rejecting: the caller decides what a hang means.
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(notInstalled(e));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut, truncated });
    });
  });
}

function notInstalled(e) {
  return codedError(
    e?.code === "ENOENT"
      ? "Claude Code's CLI (claude) was not found: install it, or set GROKBOT_DISPATCHER_CLAUDE_BIN to its full path"
      : `Claude Code's CLI could not be started: ${redactedError(e)}`,
    "not-installed",
  );
}

/** The command's output as one line for an error message: redacted, cut. */
export function cliSays({ stdout, stderr }) {
  const text = `${stderr ?? ""}\n${stdout ?? ""}`.replace(/\s+/g, " ").trim();
  return redactSecrets(text).slice(0, 400);
}

/**
 * What `claude --bg` (and `--resume <id> --bg`) printed: the background session's short id (the one `claude
 * attach`, `logs`, `stop` and `rm` take) and name, from its `backgrounded · <id> · <name>` line, and whether
 * it says it started a copy instead of continuing the session (`note: … copy …`).
 * @returns {{ shortId: string | null, name: string | null, copied: boolean }}
 */
export function parseBackgrounded(text) {
  let shortId = null;
  let name = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = /^\s*backgrounded\s*·\s*([A-Za-z0-9_-]{4,64})(?:\s*·\s*(.+?))?\s*$/.exec(line);
    if (m) {
      shortId = m[1];
      name = m[2] ?? null;
    }
  }
  const copied = /^\s*note:.*\bcopy\b/im.test(String(text ?? ""));
  return { shortId, name, copied };
}

/** The CLI refused to start a session in a folder whose workspace trust was never accepted. */
export function isTrustRefusal(text) {
  return /workspace not trusted/i.test(String(text ?? ""));
}
