import { existsSync } from "node:fs";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { envName } from "../../env.js";
import { killProcessTree } from "../../process-util.js";

/** Env var: path to a JS file to run instead of npx (for tests and installs without npx). */
export const T3_CLI_ENV = envName("T3_CLI");

/**
 * Resolve how to run the T3 CLI without spawning a shell.
 * Avoids DEP0190 (shell:true on Windows) and paths with spaces.
 * Returns { cmd, args, windowsVerbatimArguments? }.
 *
 * Resolution order:
 *  1. GROKBOT_DISPATCHER_T3_CLI — a JS file run with the current node (tests / no-npx installs).
 *  2. npm's own npx-cli.js found relative to the current node binary (works on both platforms).
 *  3. POSIX: the `npx` executable on PATH (a real file, no shell needed).
 *  4. Windows last resort: cmd.exe /d /s /c with each argument quoted; refuses metacharacters.
 *
 * @param {string[]} t3Args  arguments after `t3@latest`
 * @param {object} [deps]
 */
export function t3CliLaunch(t3Args, deps = {}) {
  const env = deps.env ?? process.env;
  const execPath = deps.execPath ?? process.execPath;
  const platform = deps.platform ?? process.platform;
  const existsFn = deps.existsSync ?? existsSync;

  const override = env[T3_CLI_ENV];
  if (override) {
    return { cmd: execPath, args: [override, "--yes", "t3@latest", ...t3Args] };
  }

  const npxCli = findNpxCli(execPath, platform, existsFn);
  if (npxCli) {
    return { cmd: execPath, args: [npxCli, "--yes", "t3@latest", ...t3Args] };
  }

  if (platform !== "win32") {
    return { cmd: "npx", args: ["--yes", "t3@latest", ...t3Args] };
  }

  // Windows last resort: cmd.exe with manually quoted arguments.
  const UNSAFE_RE = /["^&|<>!%()\r\n]/;
  const allArgs = ["--yes", "t3@latest", ...t3Args];
  for (const arg of allArgs) {
    if (UNSAFE_RE.test(arg)) {
      throw new Error(
        `Cannot safely pass argument to cmd.exe without a shell: ${JSON.stringify(arg)}. ` +
          `Run the npx command by hand instead.`,
      );
    }
  }
  const inner = ["npx", ...allArgs.map((a) => `"${a}"`)].join(" ");
  return { cmd: "cmd.exe", args: ["/d", "/s", "/c", inner], windowsVerbatimArguments: true };
}

function findNpxCli(execPath, platform, existsFn) {
  const dir = path.dirname(execPath);
  const candidate =
    platform === "win32"
      ? path.join(dir, "node_modules", "npm", "bin", "npx-cli.js")
      : path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js");
  return existsFn(candidate) ? candidate : null;
}

/** A T3 CLI run (`npx t3@latest …`, which may first download T3) is given up on after this long. */
export const T3_CLI_TIMEOUT_MS = 5 * 60 * 1000;
/** Output kept per stream; T3's own output is a few lines. */
const OUTPUT_CAP = 1024 * 1024;

/**
 * Run the T3 CLI (see t3CliLaunch) without a shell. Resolves { status, stdout, stderr, error }; never
 * rejects. After `deps.timeoutMs` the process is killed with everything it started (killProcessTree:
 * npx's child goes too, on Windows as well) and `error` says it timed out. stdout may hold a key: never put it in an error message.
 * @param {string[]} t3Args arguments after `t3@latest`
 */
export function runT3Cli(t3Args, deps = {}) {
  const what = `t3 ${t3Args.filter((a) => !a.startsWith("-")).slice(0, 3).join(" ")}`;
  let launch;
  try {
    launch = t3CliLaunch(t3Args, deps);
  } catch (error) {
    return Promise.resolve({ status: null, stdout: "", stderr: "", error });
  }
  const { cmd, args, windowsVerbatimArguments } = launch;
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
    proc.stdout.on("data", (chunk) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk;
    });
    proc.stderr.on("data", (chunk) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk;
    });
    let stopEscalation = () => {};
    const timer = setTimeout(() => {
      stopEscalation = killProcessTree(proc, { platform: deps.platform, kill: deps.killProcess, spawn: deps.spawn, graceMs: deps.killGraceMs });
      resolve({ status: null, stdout, stderr, error: new Error(`${what} timed out`) });
    }, deps.timeoutMs ?? T3_CLI_TIMEOUT_MS);
    proc.on("close", (code) => {
      clearTimeout(timer);
      stopEscalation();
      resolve({ status: code, stdout, stderr, error: null });
    });
    proc.on("error", (error) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr, error });
    });
  });
}
