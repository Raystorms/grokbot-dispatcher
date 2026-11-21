import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { envValue, withoutCallingT3Thread } from "../../env.js";
import { redactedError, redactSecrets } from "../../redact.js";
import { openRpc } from "./rpc.js";

/**
 * The Codex app-server daemon: one long-lived `codex app-server` per Codex home that every client shares (the
 * bots' commands, the watcher, and the user's `codex resume --remote unix://` TUI), so the threads it runs are
 * the user's to list, open live, read and take over. This module finds its control socket, starts the daemon
 * when it isn't running (`codex app-server daemon start`, which prints the socket's path) and opens initialized
 * JSON-RPC connections to it (rpc.js).
 *
 * The socket is a Unix domain socket under the Codex home (`CODEX_HOME`, as the `codex` CLI reads it, else
 * ~/.codex). Node opens a Unix socket only on macOS and Linux (on Windows `net.connect({ path })` is a named
 * pipe), so on Windows every call fails with code `codex-unsupported-platform` before anything is started.
 */

/** `codex app-server daemon start` gets this long (it may update the daemon's package first). */
export const DAEMON_START_TIMEOUT_MS = 60_000;
/** The binary run for `codex …` (no shell): GROKBOT_DISPATCHER_CODEX_BIN, else `codex` on PATH. */
export const codexBin = (env = process.env) => envValue("CODEX_BIN", env)?.trim() || "codex";

/** The Codex home the user's `codex` uses. */
export function codexHome(env = process.env) {
  const own = env.CODEX_HOME?.trim();
  return own ? path.resolve(own) : path.join(homedir(), ".codex");
}

/** Where `codex app-server daemon start` puts the control socket (also what `--remote unix://` connects to). */
export function defaultSocketPath(env = process.env) {
  return path.join(codexHome(env), "app-server-control", "app-server-control.sock");
}

/** The command the user runs to open a thread live, next to the bot: the daemon's own default socket. */
export function resumeCommand(sessionId, { worktree } = {}) {
  const cmd = `codex resume --remote unix:// ${sessionId}`;
  return worktree ? `cd ${shellQuote(worktree)} && ${cmd}` : cmd;
}

/**
 * The link that opens a thread in the ChatGPT desktop app's Codex section (the app's own `codex://threads/<id>`
 * route): the app lists threads another program started only after it restarts, and this opens one now.
 */
export function appLink(sessionId) {
  return `codex://threads/${encodeURIComponent(sessionId)}`;
}

/** A path as one POSIX shell word (the open command is pasted into a terminal on macOS or Linux). */
function shellQuote(p) {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(p) ? p : `'${String(p).replace(/'/g, `'\\''`)}'`;
}

export function assertSupportedPlatform(platform = process.platform) {
  if (platform !== "win32") return;
  const err = new Error(
    "The codex backend talks to the Codex app-server daemon over its Unix control socket, which Node can't open on Windows. Use the t3 backend there.",
  );
  err.code = "codex-unsupported-platform";
  throw err;
}

function notInstalled(bin, e) {
  const err = new Error(`Codex CLI not found (${bin}): install it (npm i -g @openai/codex) or set GROKBOT_DISPATCHER_CODEX_BIN (${e?.code ?? "error"})`);
  err.code = "codex-not-installed";
  return err;
}

/** The JSON object with a `socketPath` among the lines `daemon start` printed (it logs JSON lines on both streams). */
export function parseDaemonStart(text) {
  let found = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      const o = JSON.parse(s);
      if (o && typeof o.socketPath === "string" && o.socketPath) found = o;
    } catch {
      /* a log line */
    }
  }
  return found;
}

/**
 * Start the daemon (`codex app-server daemon start`: a no-op when it already runs) and return its socket path.
 * @param {{ env?: object, run?: (bin: string, args: string[], opts: object) => Promise<{ stdout: string, stderr: string }> }} [deps]
 */
export async function startDaemon(deps = {}) {
  const env = deps.env ?? process.env;
  const bin = codexBin(env);
  const run =
    deps.run ??
    ((file, args, opts) =>
      new Promise((resolve, reject) => {
        execFile(file, args, opts, (e, stdout, stderr) => (e ? reject(Object.assign(e, { stdout, stderr })) : resolve({ stdout, stderr })));
      }));
  let out;
  try {
    // The daemon outlives this launch and runs every Codex thread: none of them runs in the T3 thread that started it.
    out = await run(bin, ["app-server", "daemon", "start"], { timeout: DAEMON_START_TIMEOUT_MS, maxBuffer: 1024 * 1024, env: withoutCallingT3Thread(env), windowsHide: true });
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "EACCES") throw notInstalled(bin, e);
    const err = new Error(`codex app-server daemon start failed: ${redactSecrets(String(e?.stderr || e?.message || e).trim().split(/\r?\n/).slice(-3).join(" ")).slice(0, 400)}`);
    err.code = "codex-unreachable";
    throw err;
  }
  const started = parseDaemonStart(`${out.stdout}\n${out.stderr}`);
  if (!started) {
    const err = new Error("codex app-server daemon start did not say where its socket is");
    err.code = "codex-unreachable";
    throw err;
  }
  return started.socketPath;
}

/** A socket that isn't there or that nobody listens on: the daemon is not running. */
const notRunning = (e) => ["ENOENT", "ECONNREFUSED", "ENOTSOCK"].includes(e?.code);

/**
 * One initialized connection to the daemon, started first when it isn't running (`start: false`: fails instead,
 * code `codex-unreachable`).
 * @param {{ start?: boolean, env?: object, version?: string, onNotification?: Function, onRequest?: Function,
 *   onClose?: Function, openRpc?: typeof openRpc, startDaemon?: typeof startDaemon, platform?: string }} [opts]
 */
export async function connectDaemon(opts = {}) {
  assertSupportedPlatform(opts.platform);
  const env = opts.env ?? process.env;
  const open = opts.openRpc ?? openRpc;
  const listeners = { version: opts.version, onNotification: opts.onNotification, onRequest: opts.onRequest, onClose: opts.onClose };
  try {
    return await open({ socketPath: defaultSocketPath(env), ...listeners });
  } catch (e) {
    if (!notRunning(e)) throw unreachable(e);
    if (opts.start === false) throw Object.assign(unreachable(e, "the Codex app-server daemon is not running"), { notRunning: true });
  }
  const socketPath = await (opts.startDaemon ?? startDaemon)({ env });
  try {
    return await open({ socketPath, ...listeners });
  } catch (e) {
    throw unreachable(e);
  }
}

function unreachable(e, why) {
  if (e?.code && String(e.code).startsWith("codex-")) return e;
  const err = new Error(`Can't reach the Codex app-server daemon: ${why ?? redactedError(e)}`);
  err.code = "codex-unreachable";
  return err;
}

/** Run `fn(conn)` on a fresh connection, closed afterwards. */
export async function withDaemon(fn, opts = {}) {
  const conn = await connectDaemon(opts);
  try {
    return await fn(conn);
  } finally {
    conn.close();
  }
}
