import { readFileSync } from "node:fs";
import { captureFailures, CommandFailure } from "../output.js";
import { parseArgv } from "../parse-args.js";
import { failureFields, runCommand } from "../run-command.js";
import { redactSecrets } from "../../redact.js";

/** Commands a batch can't run: itself, the watcher's own run, the setup page's server and a CLI hook's event. */
export const NOT_IN_BATCH = new Set(["batch", "watch", "setup", "hook"]);
/** At most this many steps, and this much input. */
export const MAX_STEPS = 50;
const MAX_INPUT_BYTES = 1024 * 1024;

/**
 * One line's words, as a shell would split them: spaces separate; '…' is taken as it is; "…" too, but for \" and \;
 * a backslash outside quotes is kept (a Windows path). Throws on an unclosed quote.
 */
export function splitCommandLine(line) {
  const words = [];
  let word = null;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && (line[i + 1] === '"' || line[i + 1] === "\\")) word += line[++i];
      else word += c;
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else word = (word ?? "") + c;
  }
  if (quote) throw new Error(`unclosed ${quote} quote`);
  if (word !== null) words.push(word);
  return words;
}

/**
 * The batch's steps from its text: one command per line, as it would follow `grokbot-dispatcher` (which may lead it),
 * or a JSON array of its words (for text with quotes or newlines). Blank lines and lines starting with # are skipped.
 * @returns {{ line: number, argv: string[] }[]}
 */
export function parseBatch(text) {
  const steps = [];
  String(text ?? "")
    .split(/\r?\n/)
    .forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith("#")) return;
      let argv;
      try {
        if (line.startsWith("[")) {
          argv = JSON.parse(line);
          if (!Array.isArray(argv) || !argv.every((w) => typeof w === "string")) throw new Error("a JSON line is an array of strings");
        } else argv = splitCommandLine(line);
      } catch (e) {
        throw new Error(`batch line ${i + 1}: ${e.message}`);
      }
      if (argv[0] === "grokbot-dispatcher") argv = argv.slice(1);
      if (argv.length) steps.push({ line: i + 1, argv });
    });
  if (!steps.length) throw new Error("batch got no commands: one per line, from --file <path> or stdin");
  if (steps.length > MAX_STEPS) throw new Error(`batch runs at most ${MAX_STEPS} commands; got ${steps.length}`);
  return steps;
}

function readInput(values, deps) {
  const file = values.file;
  if (file !== undefined && file !== "-") return readFileSync(file, "utf8");
  const stdin = deps.stdin ?? process.stdin;
  if (stdin.isTTY) throw new Error("batch reads its commands from --file <path> or stdin, one per line");
  return readFileSync(stdin.fd ?? 0, "utf8");
}

/** A failed step's JSON: what the CLI would have printed for it alone. */
function failureOf(e) {
  if (e instanceof CommandFailure) return e.payload;
  return { ok: false, error: redactSecrets(e?.message ?? String(e)), ...failureFields(e) };
}

/**
 * `batch [--file <path>] [--keep-going]`: several commands in one call, in order, each checked as if run alone
 * (its own --bot and flags). Prints one JSON object: `ok` (every step that ran succeeded), `steps` (each one's `step`,
 * `line`, `command` and `result`, the JSON it would print alone), and `skipped` (steps not run after a failure; with
 * --keep-going every step runs). Exits 1 when a step failed.
 */
export async function run({ values, flags }, _cmd, deps = {}) {
  const text = deps.input ?? readInput(values, deps);
  if (Buffer.byteLength(text) > MAX_INPUT_BYTES) throw new Error(`batch input is over ${MAX_INPUT_BYTES} bytes`);
  const plan = parseBatch(text);
  const keepGoing = Boolean(flags["keep-going"]);
  const steps = [];
  let failed = 0;
  for (const [n, { line, argv }] of plan.entries()) {
    if (failed && !keepGoing) break;
    // Redacted: a mistyped line may put a secret where the command name goes.
    const step = { step: n + 1, line, command: redactSecrets(String(argv[0])) };
    let result;
    try {
      const parsed = parseArgv(argv);
      const cmd = parsed.positional[0];
      if (!cmd || parsed.flags.help || cmd === "help") throw new Error("a batch step can't be help: run help on its own");
      if (NOT_IN_BATCH.has(cmd)) throw new Error(`${cmd} can't run in a batch`);
      step.command = redactSecrets(cmd);
      const out = await captureFailures(() => (deps.runCommand ?? runCommand)(parsed));
      result = out === undefined ? { ok: true } : out;
    } catch (e) {
      result = failureOf(e);
    }
    if (result?.ok === false) failed++;
    steps.push({ ...step, result });
  }
  const skipped = plan.length - steps.length;
  return { ok: failed === 0, ran: steps.length, failed, skipped, steps };
}
