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
