import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { decodeText } from "./prompt-input.js";

/**
 * The secret in `file` (`--secret-file`), trimmed. Throws, never with what the file holds, when it can't be read, is
 * empty or is not text (decodeText: UTF-8, or UTF-16 with its mark, as PowerShell's `>` writes).
 */
export function readSecretFile(file) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (e) {
    throw new Error(e?.code === "ENOENT" ? `--secret-file not found: ${file}` : `--secret-file could not be read (${e?.code ?? "unknown error"}): ${file}`);
  }
  let secret;
  try {
    secret = decodeText(bytes).trim();
  } catch {
    secret = "\0";
  }
  // A NUL: UTF-16 without its mark, which reads as UTF-8 but would save a secret that never works.
  if (secret.includes("\0")) throw new Error(`--secret-file is not UTF-8 text: ${file}`);
  if (!secret) throw new Error(`--secret-file is empty: ${file}`);
  return secret;
}

/**
 * Read URL then key (the connector's secret: `deps.secretPrompt`). On a console: prompts on stderr, key typed
 * hidden. Piped stdin: first line URL, second line key.
 */
export async function readUrlAndKey(deps = {}) {
  const input = deps.stdin ?? process.stdin;
  const errOut = deps.stderr ?? process.stderr;
  if (!input.isTTY) {
    const lines = await readAllLines(input);
    return { url: lines[0] ?? "", key: lines[1] ?? "" };
  }
  const url = await prompt(input, errOut, "Webhook URL: ", false);
  const key = await prompt(input, errOut, deps.secretPrompt ?? "Webhook key (Authorization header line or value, hidden): ", true);
  return { url, key };
}

async function readAllLines(input) {
  let text = "";
  input.setEncoding?.("utf8");
  for await (const chunk of input) text += chunk;
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function prompt(input, errOut, question, hidden) {
  return new Promise((resolve) => {
    const rl = createInterface({ input, output: errOut, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => {
        if (s.includes(question)) errOut.write(question);
        else if (s.includes("\n") || s.includes("\r")) errOut.write("\n");
        else errOut.write("*".repeat(s.length));
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) errOut.write("\n");
      resolve(answer.trim());
    });
  });
}
