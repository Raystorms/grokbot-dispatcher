import { readFileSync } from "node:fs";
import { codedError } from "../coded-error.js";

/**
 * Getting a prompt into the CLI whole, newlines, quotes and all, whatever runs it.
 *
 * On Windows, `grokbot-dispatcher.cmd` hands its arguments on with cmd.exe's `%*`, and cmd.exe stops reading its
 * command line at the first line break: a multi-line `--prompt` arrives as its first line only, and every argument
 * after it is gone. So a prompt can come another way, `--prompt -` (stdin) or `--prompt-file <path>`, and the .cmd
 * passes the command line cmd.exe was started with (`GROKBOT_DISPATCHER_CMDLINE`, from `%CMDCMDLINE%`) for
 * argsCutByCmd to check. `grokbot-dispatcher.ps1` passes arguments straight to node, and says so
 * (`GROKBOT_DISPATCHER_SHIM=ps1`).
 */

export const SHIM_ENV = "GROKBOT_DISPATCHER_SHIM";
export const CMDLINE_ENV = "GROKBOT_DISPATCHER_CMDLINE";

/** What a Windows bot runs instead of an inline multi-line prompt (hints and warnings). */
const PROMPT_STDIN_HINT =
  "Pipe the prompt in and pass --prompt - (PowerShell: set $OutputEncoding = [System.Text.UTF8Encoding]::new($false), then pipe a here-string into .\\grokbot-dispatcher.cmd <command> ... --prompt -), or pass --prompt-file <path>.";

/**
 * Which wrapper started this process, read from the environment once and taken out of it, so nothing this process
 * starts (a watcher, another CLI) inherits a command line that isn't its own.
 * @returns {{ shim: "cmd" | "ps1" | null, cmdline: string | null }}
 */
export function takeShimEnv(env = process.env) {
  const shim = env[SHIM_ENV] === "cmd" || env[SHIM_ENV] === "ps1" ? env[SHIM_ENV] : null;
  const cmdline = typeof env[CMDLINE_ENV] === "string" ? env[CMDLINE_ENV] : null;
  delete env[SHIM_ENV];
  delete env[CMDLINE_ENV];
  return { shim, cmdline: shim === "cmd" ? cmdline : null };
}

/**
 * Whether cmd.exe cut this command's arguments: it was started with a line break in its command line (a multi-line
 * argument), and none of the arguments node got has one (so they stop at that line break). Then an argument was cut
 * to its first line and the ones after it were dropped: the command must not run on them.
 */
export function argsCutByCmd({ shim, cmdline }, argv) {
  if (shim !== "cmd" || !cmdline || !/[\r\n]/.test(cmdline)) return false;
  return !argv.some((a) => /[\r\n]/.test(a));
}

/** The error a command cut by cmd.exe fails with, before anything runs. */
export function cutArgsError() {
  return codedError(
    "This command's arguments were cut at a line break: cmd.exe (grokbot-dispatcher.cmd) passes a multi-line argument as its first line only, and drops every argument after it. Nothing was run.",
    "args-cut-by-cmd",
    { hint: PROMPT_STDIN_HINT },
  );
}

function promptError(message, code) {
  return codedError(message, code, { hint: PROMPT_STDIN_HINT });
}

const decoder = (label) => new TextDecoder(label, { fatal: true });

/**
 * The bytes of a file the user saved, as text: UTF-8 (a leading byte-order mark dropped, as Windows PowerShell 5.1 writes one), or
 * UTF-16 with its mark (what `>` and Out-File write there). Anything else (a file saved in a legacy code page, or one
 * cut mid-character) throws rather than being read with letters turned to garbage.
 */
export function decodeText(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const [label, body] =
    buf[0] === 0xff && buf[1] === 0xfe ? ["utf-16le", buf.subarray(2)] : buf[0] === 0xfe && buf[1] === 0xff ? ["utf-16be", buf.subarray(2)] : ["utf-8", buf];
  return decoder(label).decode(body).replace(/^\uFEFF/, "");
}

/** A prompt's bytes as text (decodeText), or the error that says how to save or pipe it. */
export function decodePrompt(bytes, from) {
  try {
    return decodeText(bytes);
  } catch {
    throw promptError(`The prompt from ${from} is not valid UTF-8 or UTF-16 text: save it as UTF-8 (Set-Content -Encoding utf8), or pipe it in with $OutputEncoding set to UTF-8.`, "prompt-not-utf8");
  }
}

/**
 * A prompt read from stdin or a file, trailing blanks dropped. Nothing but blanks, or a lone `-` (which would be taken
 * for `--prompt -` again when the command passes it on, as next does to launch), is refused.
 */
export function promptText(text, from) {
  const out = String(text).trimEnd();
  if (!out.trim()) throw promptError(`The prompt from ${from} is empty.`, "prompt-empty");
  if (out.trim() === "-") throw promptError(`The prompt from ${from} is just "-": that is no prompt.`, "prompt-empty");
  return out;
}

/**
 * `--prompt -`: the prompt from stdin, whole. Read by the CLI's entry before the command runs (a batch reads its own
 * steps from stdin, so a step can't). A terminal on stdin, or nothing piped in, fails.
 */
export function readStdinPrompt(deps = {}) {
  const stdin = deps.stdin ?? process.stdin;
  if (stdin.isTTY) throw promptError("--prompt - reads the prompt from stdin, but nothing was piped in.", "prompt-empty");
  return promptText(decodePrompt((deps.readFileSync ?? readFileSync)(stdin.fd ?? 0), "stdin"), "stdin");
}

/** Commands that take a prompt. */
const PROMPT_COMMANDS = new Set(["launch", "send", "next"]);

/**
 * Before a command runs: `--prompt -` read from stdin into `values.prompt` (the parsed line is changed in place).
 * @returns {"stdin" | "file" | "inline" | null} where the prompt comes from
 */
export function resolvePromptInput(parsed, deps = {}) {
  if (!PROMPT_COMMANDS.has(parsed.positional[0])) return null;
  const { values } = parsed;
  if (values["prompt-file"] !== undefined) return "file";
  if (values.prompt === "-") {
    values.prompt = readStdinPrompt(deps);
    return "stdin";
  }
  return values.prompt !== undefined ? "inline" : null;
}

/**
 * A warning for the command's result when its prompt may have been cut without anyone being able to tell: on Windows,
 * an inline one-line `--prompt` that came through no wrapper of this install (npm's own .cmd shim cuts it the same
 * way, and doesn't say what it was started with). Through grokbot-dispatcher.cmd a cut is caught for sure, and
 * grokbot-dispatcher.ps1 never cuts; stdin and files never do.
 */
export function promptWarning({ from, prompt, shim, platform = process.platform }) {
  if (platform !== "win32" || from !== "inline" || shim || /[\r\n]/.test(prompt ?? "")) return null;
  return `The --prompt arrived as one line. If it had more lines, they were cut off on the way (a .cmd wrapper passes only the first line) and the thread got only this one: send the rest. ${PROMPT_STDIN_HINT}`;
}
