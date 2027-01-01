import { existsSync } from "node:fs";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { envName } from "../../env.js";
import { readText } from "../../json-store.js";
import { t3BaseDir } from "../../paths.js";
import { killProcessTree } from "../../process-util.js";

/** Env var: path to a JS file to run instead of T3's CLI (for tests and installs with neither the app nor npx). */
export const T3_CLI_ENV = envName("T3_CLI");

/** npx's arguments before T3's own. */
const NPX_T3 = ["--yes", "t3@latest"];
/** Which CLI ran, said when a run fails: one older than the T3 that wrote the database can't read it. */
const NPX_NOTE = " (run through npx t3@latest; if the T3 Code app is installed, open it once so its own CLI is used)";
const APP_NOTE = " (run with the installed T3 Code app's CLI)";

/**
 * Resolve how to run the T3 CLI without spawning a shell.
 * Avoids DEP0190 (shell:true on Windows) and paths with spaces.
 * Returns { cmd, args, env?, note?, windowsVerbatimArguments? } (`env`: variables to add to the process's own;
 * `note`: which CLI it is, for an error message).
 *
 * Resolution order:
 *  1. GROKBOT_DISPATCHER_T3_CLI: a JS file run with the current node (tests / no-npx installs).
 *  2. The installed T3 app's own CLI (appCliLaunch). It matches the app's database; the npm release can be
 *     older than the app (a nightly) and then refuses a database the app has migrated.
 *  3. npm's own npx-cli.js found relative to the current node binary (works on both platforms).
 *  4. POSIX: the `npx` executable on PATH (a real file, no shell needed).
 *  5. Windows last resort: cmd.exe /d /s /c with each argument quoted; refuses metacharacters.
 *
 * @param {string[]} t3Args  the T3 CLI's arguments
 * @param {object} [deps]
 */
export function t3CliLaunch(t3Args, deps = {}) {
  const env = deps.env ?? process.env;
  const execPath = deps.execPath ?? process.execPath;
  const platform = deps.platform ?? process.platform;
  const existsFn = deps.existsSync ?? existsSync;
  const npxArgs = [...NPX_T3, ...t3Args];

  const override = env[T3_CLI_ENV];
  if (override) return { cmd: execPath, args: [override, ...npxArgs] };

  const app = appCliLaunch(t3Args, { ...deps, platform, existsSync: existsFn });
  if (app) return app;

  const npxCli = findNpxCli(execPath, platform, existsFn);
  if (npxCli) return { cmd: execPath, args: [npxCli, ...npxArgs], note: NPX_NOTE };

  if (platform !== "win32") return { cmd: "npx", args: npxArgs, note: NPX_NOTE };

  // Windows last resort: cmd.exe with manually quoted arguments.
  const UNSAFE_RE = /["^&|<>!%()\r\n]/;
  for (const arg of npxArgs) {
    if (UNSAFE_RE.test(arg)) {
      throw new Error(
        `Cannot safely pass argument to cmd.exe without a shell: ${JSON.stringify(arg)}. ` +
          `Run the npx command by hand instead.`,
      );
    }
  }
  const inner = ["npx", ...npxArgs.map((a) => `"${a}"`)].join(" ");
  return { cmd: "cmd.exe", args: ["/d", "/s", "/c", inner], note: NPX_NOTE, windowsVerbatimArguments: true };
}

/**
 * The CLI bundled with the installed T3 app, through the launcher the app writes in its data folder each time it
 * starts (`~/.t3/bin/t3`, on Windows `t3.cmd`). Null when there is no launcher, or the app it names is gone.
 *  - POSIX: the launcher is run itself (a script with a `#!` line; for an AppImage it also mounts the app).
 *  - Windows: Node can't start a `.cmd` without a shell, so the app's exe is started the way the launcher's last
 *    line does (`"<exe>" "<cli entry>" %*`). Null for a launcher without such a line.
 */
function appCliLaunch(t3Args, deps) {
  const win = deps.platform === "win32";
  const launcher = (win ? path.win32 : path.posix).join((deps.t3BaseDir ?? t3BaseDir)(), "bin", win ? "t3.cmd" : "t3");
  const text = (deps.readText ?? readText)(launcher);
  if (text === null) return null;
  if (win) {
    const run = /^"([^"\r\n]+)" "([^"\r\n]+)" %\*\r?$/m.exec(text);
    if (!run) return null;
    // A batch file writes a literal % as %%.
    const [exe, entry] = run.slice(1).map((p) => p.replaceAll("%%", "%"));
    return deps.existsSync(exe) ? { cmd: exe, args: [entry, ...t3Args], env: { ELECTRON_RUN_AS_NODE: "1" }, note: APP_NOTE } : null;
  }
  // The app's path as the launcher quotes it: in single quotes, one inside written '"'"'.
  const app = /^app='(.*)'$/m.exec(text)?.[1].replaceAll(`'"'"'`, "'");
  return app === undefined || deps.existsSync(app) ? { cmd: launcher, args: t3Args, note: APP_NOTE } : null;
}

function findNpxCli(execPath, platform, existsFn) {
  const dir = path.dirname(execPath);
  const candidate =
    platform === "win32"
      ? path.join(dir, "node_modules", "npm", "bin", "npx-cli.js")
      : path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js");
  return existsFn(candidate) ? candidate : null;
}

/** A T3 CLI run (through npx it may first download T3) is given up on after this long. */
const T3_CLI_TIMEOUT_MS = 5 * 60 * 1000;
/** Output kept per stream; T3's own output is a few lines. */
const OUTPUT_CAP = 1024 * 1024;

/**
 * Run the T3 CLI (see t3CliLaunch) without a shell. Resolves { status, stdout, stderr, error, note }; never
 * rejects. After `deps.timeoutMs` the process is killed with everything it started (killProcessTree:
 * npx's child goes too, on Windows as well) and `error` says it timed out. stdout may hold a key: never put it in an error message.
 * `note` is for the message of a run that failed: which CLI ran ("" for the override).
 * @param {string[]} t3Args the T3 CLI's arguments
 */
export async function runT3Cli(t3Args, deps = {}) {
  const what = `t3 ${t3Args.filter((a) => !a.startsWith("-")).slice(0, 3).join(" ")}`;
  let launch;
  try {
    launch = t3CliLaunch(t3Args, deps);
  } catch (error) {
    return { status: null, stdout: "", stderr: "", error, note: NPX_NOTE };
  }
  return { ...(await runLaunch(launch, what, deps)), note: launch.note ?? "" };
}

/** Start `launch` and gather what it prints, until it ends or is given up on. */
function runLaunch(launch, what, deps) {
  const { cmd, args, env, windowsVerbatimArguments } = launch;
  const spawnFn = deps.spawn ?? nodeSpawn;
  const isWin = (deps.platform ?? process.platform) === "win32";
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawnFn(cmd, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(isWin ? {} : { detached: true }),
        ...(env ? { env: { ...(deps.env ?? process.env), ...env } } : {}),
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
