import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { killProcessTree } from "../../lib/process-util.js";

/** Variables that say where a CLI's own sign-in and sessions are: kept for both sides. */
const KEEP = new Set(["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_HOME", "CODEX_API_KEY"]);

/**
 * The environment without what an agent session or T3 thread running the benchmark put there (its session ids, feature
 * switches and effort), so a run started from one is the same as a run started from a terminal.
 */
export function cleanEnv(env = process.env) {
  const drop = (name) => !KEEP.has(name) && /^(CLAUDE|CODEX|T3CODE|MCP_|GROKBOT_DISPATCHER_(THREAD|BACKEND)$|NODE_TEST_CONTEXT$)/.test(name);
  return Object.fromEntries(Object.entries(env).filter(([name]) => !drop(name.toUpperCase())));
}

/** The full path of a program on PATH (with PATHEXT's endings on Windows), or null. */
export function findProgram(name, { env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const get = (key) => env[Object.keys(env).find((k) => k.toUpperCase() === key)] ?? "";
  const endings = platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  for (const dir of get("PATH").split(pathImpl.delimiter).filter(Boolean)) {
    for (const ending of endings) {
      const file = pathImpl.join(dir, name + ending);
      if (exists(file)) return file;
    }
  }
  return null;
}

/** What spawn needs to run `file`: Windows runs a .cmd only through its shell, which takes plain arguments only. */
export function spawnPlan(file, args, platform = process.platform) {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return { file, args, shell: false };
  const odd = args.find((arg) => !/^[\w.,:/=-]+$/.test(arg));
  if (odd !== undefined) throw new Error(`Can't pass ${JSON.stringify(odd)} to a .cmd program`);
  return { file: [`"${file}"`, ...args].join(" "), args: [], shell: true };
}

/** Run a program to its end: `{ code, stdout, stderr, ms, timedOut }`. At `timeoutMs` it and all it started is stopped. */
export function run(program, programArgs, { cwd, env = cleanEnv(), input = "", timeoutMs = 120_000, started: onStart } = {}) {
  const { file, args, shell } = spawnPlan(program, programArgs);
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(file, args, { cwd, env, shell, windowsHide: true, detached: process.platform !== "win32" });
    if (child.pid) onStart?.(child.pid);
    const out = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => (out[name] += text));
    let stopKill = null;
    const timer = setTimeout(() => (stopKill = killProcessTree(child)), timeoutMs);
    child.stdin.on("error", () => {}); // it may end without reading its input
    child.stdin.end(input);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      stopKill?.();
      resolve({ code, ...out, ms: Math.round(performance.now() - started), timedOut: stopKill !== null });
    });
  });
}

/** `run` for a step that must work: its stdout, or an error with what it printed. */
export async function must(program, args, options) {
  const result = await run(program, args, options);
  if (result.code !== 0) throw new Error(`${path.basename(program)} ${args[0]} failed (${result.timedOut ? "timeout" : result.code}): ${(result.stderr || result.stdout).trim().slice(0, 600)}`);
  return result.stdout;
}
