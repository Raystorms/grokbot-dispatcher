import { readFileSync } from "node:fs";
import { decodePrompt, promptText } from "./prompt-input.js";

/** Command-line values the commands read the same way, whichever backend runs them. */

/** The runtime modes a thread can be launched in, widest last. */
export const RUNTIME_MODE_NAMES = ["approval-required", "auto-accept-edits", "auto", "full-access"];

/**
 * `--runtime <mode>` of launch (and next), as given; null when left out: the thread then gets its backend's default (on
 * T3 the mode of the T3 thread running the launch, else the default runtime mode in T3's own settings, else
 * `full-access`, or `auto` when T3's default can't be read; lib/backend/t3/launch.js launchRuntimeMode). An explicit
 * `full-access` still needs `--allow-full-access`.
 * @returns {string | null}
 */
export function resolveRuntimeMode(values, flags = {}) {
  const mode = values.runtime;
  if (mode === undefined) return null;
  if (!RUNTIME_MODE_NAMES.includes(mode)) {
    throw new Error(`Invalid --runtime "${mode}" (one of ${RUNTIME_MODE_NAMES.join(", ")})`);
  }
  if (mode === "full-access" && !flags["allow-full-access"]) {
    throw new Error('Refusing runtimeMode "full-access" without --allow-full-access');
  }
  return mode;
}


/**
 * The prompt of launch, send or next: `--prompt-file <path>` (UTF-8, or UTF-16 with its mark: lib/cli/prompt-input.js
 * decodePrompt), else `--prompt <text>`. `--prompt -` (stdin) is read by the CLI's entry before the command runs; one
 * still here is a batch step's, whose stdin is the batch itself.
 */
export function readPromptForCommand(values, commandName, deps = {}) {
  const read = deps.readFileSync ?? readFileSync;
  if (values["prompt-file"]) {
    const raw = read(values["prompt-file"]);
    return promptText(typeof raw === "string" ? raw.replace(/^\uFEFF/, "") : decodePrompt(raw, values["prompt-file"]), values["prompt-file"]);
  }
  if (values.prompt === "-") throw new Error(`${commandName} --prompt - reads stdin, which a batch step can't: give the prompt with <<WORD or --prompt-file`);
  if (values.prompt) return values.prompt;
  throw new Error(`${commandName} requires --prompt, --prompt - (stdin) or --prompt-file`);
}

export function parseAnswersJson(raw) {
  if (raw === undefined) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`--answers is not valid JSON: ${e.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error('--answers must be a JSON object, e.g. {"q1": "Yes"}');
  }
  return parsed;
}

export function parseLast(raw) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --last "${raw}" (expected a positive whole number)`);
  return n;
}

/** `--pr <n>`: a pull request number (a leading `#` is fine). */
export function prNumber(raw, commandName) {
  const s = String(raw ?? "").trim().replace(/^#/, "");
  if (!/^[1-9]\d{0,9}$/.test(s)) throw new Error(`${commandName} requires --pr <number>`);
  return Number(s);
}

/** `--test-timeout <minutes>` (1-240) in ms, or undefined when not given. */
export function testTimeoutMs(raw) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1 || n > 240) throw new Error(`Invalid --test-timeout "${raw}" (minutes, 1-240)`);
  return Math.round(n * 60_000);
}

/** `--timeout <minutes>` of merge-when-green (1 minute to a day), or undefined when not given. */
export function mergeTimeoutMin(raw, max) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1 || n > max) throw new Error(`Invalid --timeout "${raw}" (minutes, 1-${max})`);
  return Math.round(n);
}
