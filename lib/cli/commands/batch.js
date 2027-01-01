import { modelToggles } from "../../model-toggles.js";
import { readFileSync } from "node:fs";
import { captureFailures, CommandFailure } from "../output.js";
import { parseArgv } from "../parse-args.js";
import { ATTACH_COMMANDS, ATTACH_ONLY, failureFields, HELP_HINT } from "../failure.js";
import { preloadCommands, runCommand } from "../run-command.js";
import { checkBotFlags } from "../bot-flags.js";
import { COMMAND_MODULES } from "./index.js";
import { redactedError, redactSecrets } from "../../redact.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `batch [--file <path>] [--keep-going] [--dry-run] [--bot <id>] [--any-thread]
     [--fast | --no-fast] [--ultracode | --no-ultracode] (defaults for launch, next, send and model)
     Several commands in one call, in order: one per line from --file or stdin, written as after
     grokbot-dispatcher (quotes as in a shell), or a JSON array of its words; # comments. Each
     is checked as if run alone (its own --bot; a step without one takes the batch's --bot, and
     its --any-thread where the step takes it; listings too: threads, sessions and store --search
     then list the bot's own). One JSON object: ok, and each step's result in
     order. Stops at the first failure (the rest are skipped) unless --keep-going; exit 1 when a
     step failed. With --dry-run, checks every step (launch/next in full, other steps syntax-only,
     nothing executed or created) and reports all of them. Not batch, watch, setup, hook or harness.`;

/** Commands a batch can't run: itself, the watcher's own run, the setup page's server, a CLI hook's event and the hooks' own settings. */
export const NOT_IN_BATCH = new Set(["batch", "watch", "setup", "hook", "harness"]);
/**
 * The batch's own flags its steps take when they don't give them: `--bot` (the bot's agent ID, so `send --thread …`
 * needs no `--bot` of its own), `--any-thread` (only into the commands that take it: `keep-open` refuses it, and
 * the rest have no other bot's thread to reach), and `--dry-run` (into `launch` and `next` steps). A step's own
 * `--bot` wins. `--bot` goes into every step, listings too (`threads`, `sessions`, `store --search` then list the
 * bot's own): a listing of every bot's runs outside the batch, or in one without `--bot`. Not into a plain `store` (its summary).
 */
const TOGGLE_COMMANDS = new Set(["launch", "next", "model", "send"]);
const INHERITED_VALUES = ["bot"];
const INHERITED_FLAGS = ["any-thread", "dry-run"];
/** Commands whose full `--dry-run` runs inside `batch --dry-run`. */
const DRY_RUN_STEP_COMMANDS = new Set(["launch", "next"]);
/** The commands that take `--any-thread` (each checks a thread against the bot's own with lib/state/thread-access.js). */
const ANY_THREAD_COMMANDS = new Set([
  "send", "read", "compact", "interrupt", "stop", "fork", "rename", "claim", "model", "answer", "approve", "auto-resume", "pause-at",
  "settle", "unsettle", "archive", "unarchive", "snooze", "unsnooze", "takeover", "handback",
]);

/** A step's parsed line with the batch's shared flags it doesn't set itself (see INHERITED_VALUES). */
function inheritShared(parsed, cmd, shared) {
  const values = { ...parsed.values };
  const defaults = TOGGLE_COMMANDS.has(cmd) ? modelToggles(shared.flags ?? {}) : {};
  const flags = { ...defaults, ...parsed.flags };
  for (const name of INHERITED_VALUES) {
    // A plain `store` (its summary, or --check) takes no --bot: there --bot is a search filter, and would turn it into a listing.
    if (name === "bot" && cmd === "store" && values.search === undefined) continue;
    if (values[name] === undefined && shared.values?.[name] !== undefined) values[name] = shared.values[name];
  }
  // On `batch --dry-run --bot <id> --bot-name <name>`, runCommand skips writing bots.json: pass `--bot-name` down
  // so launch/next dry-run steps for the same bot still see its display name.
  if (shared.flags?.["dry-run"] && shared.values?.["bot-name"] !== undefined && values["bot-name"] === undefined && values.bot === shared.values?.bot) {
    values["bot-name"] = shared.values["bot-name"];
  }
  for (const name of INHERITED_FLAGS) {
    if (name === "any-thread" && !ANY_THREAD_COMMANDS.has(cmd)) continue;
    if (name === "dry-run" && !DRY_RUN_STEP_COMMANDS.has(cmd)) continue;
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
export function parseBatch(text, { collectErrors = false } = {}) {
  const steps = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const at = i + 1;
    let argv;
    let hereEnd = -1;
    try {
      if (line.startsWith("[")) {
        try {
          argv = JSON.parse(line);
        } catch {
          throw new Error("invalid JSON array line");
        }
        if (!Array.isArray(argv) || !argv.every((w) => typeof w === "string")) throw new Error("a JSON line is an array of strings");
      } else {
        const here = HEREDOC_RE.exec(line);
        if (here) {
          // Find the heredoc terminator BEFORE tokenizing the header so a malformed header skips the body instead of parsing it as commands.
          hereEnd = lines.findIndex((l, j) => j > i && l.trim() === here[1]);
          if (hereEnd < 0) {
            const err = new Error(`no line ${here[1]} ends the text that <<${here[1]} starts`);
            err.unterminatedHeredoc = true;
            throw err;
          }
        }
        argv = splitCommandLine(here ? line.slice(0, here.index) : line);
        if (here) {
          const body = lines.slice(i + 1, hereEnd).join("\n").replace(/\s+$/, "");
          if (!body.trim()) throw new Error(`the text <<${here[1]} starts is empty`);
          argv.push(body);
          i = hereEnd;
        }
      }
    } catch (e) {
      const err = new Error(`batch line ${at}: ${e.message}`);
      if (!collectErrors) throw err;
      // Never put the raw line in argv[0] (it becomes steps[].command and could leak prompts or URLs).
      steps.push({ line: at, argv: ["<malformed>"], parseError: err });
      if (e.unterminatedHeredoc) break;
      if (hereEnd > i) i = hereEnd;
      continue;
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
  return { ok: false, error: redactedError(e), ...failureFields(e) };
}

/** Validate a non-launch step during `batch --dry-run` using the live command's own `validateArgs` (if exported), without executing it or mutating state. */
async function dryRunOtherStep(parsed, cmd, unloaded) {
  if (parsed.lists.attach && !ATTACH_COMMANDS.has(cmd)) {
    return { ok: false, dryRun: true, error: ATTACH_ONLY };
  }
  if (!Object.hasOwn(COMMAND_MODULES, cmd)) {
    return { ok: false, dryRun: true, error: `Unknown command "${redactSecrets(cmd)}"`, hint: HELP_HINT };
  }
  checkBotFlags(parsed);
  if (Object.hasOwn(unloaded, cmd)) throw unloaded[cmd];
  const mod = await COMMAND_MODULES[cmd]();
  if (typeof mod.validateArgs === "function") mod.validateArgs(parsed, cmd);
  return {
    ok: true,
    dryRun: true,
    executed: false,
    ...modelToggles(parsed.flags),
    note: `${cmd} was syntax-checked only (batch --dry-run checks launch and next in full and executes no command)`,
  };
}

/**
 * `batch [--file <path>] [--keep-going] [--dry-run] [--bot <id>] [--any-thread]`: several commands in one call, in
 * order, each checked as if run alone (its own --bot and flags; the batch's `--bot`, `--any-thread` and `--dry-run`
 * for a step that gives none, inheritShared). Prints one JSON object: `ok` (every step that ran succeeded), `steps`
 * (each one's `step`, `line`, `command` and `result`, the JSON it would print alone), and `skipped` (steps not run
 * after a failure; with --keep-going or --dry-run every step is checked and reported). Exits 1 when a step failed.
 * Every step's command is loaded before the first one runs (preloadCommands): a step may replace this install's files,
 * and the steps after it still run the code the batch started with. A step whose command couldn't be loaded then fails
 * on its own turn, without running.
 */
export async function run({ values, flags }, _cmd, deps = {}) {
  const text = deps.input ?? readInput(values, deps);
  if (Buffer.byteLength(text) > MAX_INPUT_BYTES) throw new Error(`batch input is over ${MAX_INPUT_BYTES} bytes`);
  const dryRun = Boolean(flags["dry-run"]);
  // Each line is read once: one that doesn't parse, or names what a batch can't run, fails on its own turn.
  const plan = parseBatch(text, { collectErrors: dryRun }).map((step) => {
    if (step.parseError) return { ...step, error: step.parseError };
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
  const keepGoing = Boolean(flags["keep-going"]) || dryRun;
  const unloaded = await (deps.preloadCommands ?? preloadCommands)(plan.filter((step) => step.cmd).map((step) => step.cmd));
  // Track `--bot-name` seen in earlier steps during `batch --dry-run` without writing bots.json.
  const dryRunBotNames = new Map();
  if (dryRun && values.bot && values["bot-name"]) dryRunBotNames.set(String(values.bot).toLowerCase(), values["bot-name"]);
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
      let stepParsed = parsed;
      if (dryRun) {
        const botKey = stepParsed.values.bot ? String(stepParsed.values.bot).toLowerCase() : null;
        if (botKey && stepParsed.values["bot-name"] === undefined && dryRunBotNames.has(botKey)) {
          stepParsed = { ...stepParsed, values: { ...stepParsed.values, "bot-name": dryRunBotNames.get(botKey) } };
        }
      }
      if (dryRun && !DRY_RUN_STEP_COMMANDS.has(cmd)) {
        result = await captureFailures(() => dryRunOtherStep(stepParsed, cmd, unloaded));
      } else {
        // Not tried again: the files it would be read from now may no longer be the ones the batch started with.
        if (Object.hasOwn(unloaded, cmd)) throw unloaded[cmd];
        const out = await captureFailures(() => (deps.runCommand ?? runCommand)(stepParsed));
        result = out === undefined ? { ok: true } : out;
      }
      if (dryRun && stepParsed.values.bot && stepParsed.values["bot-name"] && result?.ok !== false) {
        dryRunBotNames.set(String(stepParsed.values.bot).toLowerCase(), stepParsed.values["bot-name"]);
      }
    } catch (e) {
      result = dryRun ? { ...failureOf(e), dryRun: true } : failureOf(e);
    }
    if (result?.ok === false) failed++;
    steps.push({ ...step, result });
  }
  const skipped = plan.length - steps.length;
  return { ok: failed === 0, ...(dryRun ? { dryRun: true } : {}), ran: steps.length, failed, skipped, steps };
}
