import { readFileSync } from "node:fs";
import { captureFailures, CommandFailure } from "../output.js";
import { parseArgv } from "../parse-args.js";
import { failureFields, preloadCommands, runCommand } from "../run-command.js";
import { redactSecrets } from "../../redact.js";

/** Commands a batch can't run: itself, the watcher's own run, the setup page's server and a CLI hook's event. */
export const NOT_IN_BATCH = new Set(["batch", "watch", "setup", "hook"]);
/**
 * The batch's own flags its steps take when they don't give them: `--bot` (the bot's agent ID, so `send --thread …`
 * needs no `--bot` of its own) and `--any-thread` (only into the commands that take it: `keep-open` refuses it, and
 * the rest have no other bot's thread to reach). A step's own `--bot` wins. Not into `store`, `threads` or `sessions`,
 * where `--bot` narrows a listing (every thread, every bot) rather than saying who runs it: such a step lists what it
 * would alone.
 */
const INHERITED_VALUES = ["bot"];
const INHERITED_FLAGS = ["any-thread"];
const NO_INHERITED_BOT = new Set(["store", "threads", "sessions"]);
/** The commands that take `--any-thread` (each checks a thread against the bot's own with lib/state/thread-access.js). */
const ANY_THREAD_COMMANDS = new Set([
  "send", "read", "compact", "interrupt", "stop", "fork", "rename", "model", "answer", "approve", "auto-resume",
  "settle", "unsettle", "archive", "unarchive", "snooze", "unsnooze", "takeover", "handback",
]);

/** A step's parsed line with the batch's shared flags it doesn't set itself (see INHERITED_VALUES). */
export function inheritShared(parsed, cmd, shared) {
  const values = { ...parsed.values };
  const flags = { ...parsed.flags };
  for (const name of INHERITED_VALUES) {
    if (values[name] === undefined && shared.values?.[name] !== undefined && !(name === "bot" && NO_INHERITED_BOT.has(cmd))) values[name] = shared.values[name];
  }
  for (const name of INHERITED_FLAGS) {
    if (name === "any-thread" && !ANY_THREAD_COMMANDS.has(cmd)) continue;
    if (shared.flags?.[name] && flags[name] === undefined) flags[name] = true;
  }
  return { ...parsed, values, flags };
}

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

/** A step line's last word `<<WORD`: the lines after it, up to one that is just WORD, are that word's text. */
const HEREDOC_RE = /(?:^|\s)<<([A-Za-z_][A-Za-z0-9_-]{0,31})\s*$/;

/**
 * The batch's steps from its text: one command per line, as it would follow `grokbot-dispatcher` (which may lead it),
 * or a JSON array of its words (for text with quotes or newlines). Blank lines and lines starting with # are skipped.
 * A line may end in `<<WORD` (a flag's value, as in `--prompt <<P1`): the lines after it, up to a line that is just
 * `WORD`, are that value as they are (several lines, quotes and all; trailing blank lines dropped), so several launches
 * with long prompts fit one batch without prompt files.
 * @returns {{ line: number, argv: string[] }[]}
 */
export function parseBatch(text) {
  const steps = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const at = i + 1;
    let argv;
    try {
      if (line.startsWith("[")) {
        argv = JSON.parse(line);
        if (!Array.isArray(argv) || !argv.every((w) => typeof w === "string")) throw new Error("a JSON line is an array of strings");
      } else {
        const here = HEREDOC_RE.exec(line);
        argv = splitCommandLine(here ? line.slice(0, here.index) : line);
        if (here) {
          const end = lines.findIndex((l, j) => j > i && l.trim() === here[1]);
          if (end < 0) throw new Error(`no line ${here[1]} ends the text that <<${here[1]} starts`);
          const body = lines.slice(i + 1, end).join("\n").replace(/\s+$/, "");
          if (!body.trim()) throw new Error(`the text <<${here[1]} starts is empty`);
          argv.push(body);
          i = end;
        }
      }
    } catch (e) {
      throw new Error(`batch line ${at}: ${e.message}`);
    }
    if (argv[0] === "grokbot-dispatcher") argv = argv.slice(1);
    if (argv.length) steps.push({ line: at, argv });
  }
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
 * `batch [--file <path>] [--keep-going] [--bot <id>] [--any-thread]`: several commands in one call, in order, each
 * checked as if run alone (its own --bot and flags; the batch's `--bot` and `--any-thread` for a step that gives none,
 * inheritShared). Prints one JSON object: `ok` (every step that ran succeeded), `steps` (each one's `step`,
 * `line`, `command` and `result`, the JSON it would print alone), and `skipped` (steps not run after a failure; with
 * --keep-going every step runs). Exits 1 when a step failed. Every step's command is loaded before the first one
 * runs (preloadCommands): a step may replace this install's files, and the steps after it still run the code the
 * batch started with. A step whose command couldn't be loaded then fails on its own turn, without running.
 */
export async function run({ values, flags }, _cmd, deps = {}) {
  const text = deps.input ?? readInput(values, deps);
  if (Buffer.byteLength(text) > MAX_INPUT_BYTES) throw new Error(`batch input is over ${MAX_INPUT_BYTES} bytes`);
  // Each line is read once: one that doesn't parse, or names what a batch can't run, fails on its own turn.
  const plan = parseBatch(text).map((step) => {
    try {
      const parsed = parseArgv(step.argv);
      const cmd = parsed.positional[0];
      if (!cmd || parsed.flags.help || cmd === "help") throw new Error("a batch step can't be help: run help on its own");
      if (NOT_IN_BATCH.has(cmd)) throw new Error(`${cmd} can't run in a batch`);
      return { ...step, parsed: inheritShared(parsed, cmd, { values, flags }), cmd };
    } catch (error) {
      return { ...step, error };
    }
  });
  const keepGoing = Boolean(flags["keep-going"]);
  const unloaded = await (deps.preloadCommands ?? preloadCommands)(plan.filter((step) => step.cmd).map((step) => step.cmd));
  const steps = [];
  let failed = 0;
  for (const [n, { line, argv, parsed, cmd, error }] of plan.entries()) {
    if (failed && !keepGoing) break;
    // Redacted: a mistyped line may put a secret where the command name goes.
    const step = { step: n + 1, line, command: redactSecrets(String(argv[0])) };
    let result;
    try {
      if (error) throw error;
      step.command = redactSecrets(cmd);
      // Not tried again: the files it would be read from now may no longer be the ones the batch started with.
      if (Object.hasOwn(unloaded, cmd)) throw unloaded[cmd];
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
