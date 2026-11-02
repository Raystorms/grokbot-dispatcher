import { readFileSync } from "node:fs";

/** Command-line values the commands read the same way, whichever backend runs them. */

export function resolveRuntimeMode(values, flags) {
  const mode = values.runtime ?? "auto";
  if (mode === "full-access" && !flags["allow-full-access"]) {
    throw new Error('Refusing runtimeMode "full-access" without --allow-full-access');
  }
  return mode;
}

export function readPromptForCommand(values, commandName, deps = {}) {
  const read = deps.readFileSync ?? readFileSync;
  if (values["prompt-file"]) {
    return read(values["prompt-file"], "utf8").trimEnd();
  }
  if (values.prompt) return values.prompt;
  throw new Error(`${commandName} requires --prompt or --prompt-file`);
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
