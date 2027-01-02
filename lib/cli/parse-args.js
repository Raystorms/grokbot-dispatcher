import { MODEL_TOGGLES } from "../model-toggles.js";
/**
 * Minimal argv parser for fixed subcommands (PowerShell-friendly, no deps).
 */

const TOGGLE = new RegExp(`^--(no-)?(${MODEL_TOGGLES.join("|")})(=|$)`);
const BOOL_FLAGS = new Set([
  "--local",
  "--worktree",
  "--allow-full-access",
  "--help",
  "--wait",
  "--any-thread",
  "--claim",
  "--assistant-only",
  "--explain",
  "--dry-run",
  "--status",
  "--stop",
  "--run",
  "--all",
  "--steps",
  "--skip-lfs",
  "--off",
  "--open",
  "--gui",
  "--reset",
  "--renew",
  "--remote-control",
  "--json",
  "--check",
  "--restart-watcher",
  "--restart",
  "--cancel",
  "--rerun-failed-once",
  "--no-rerun-cancelled",
  "--no-update-branch",
  "--repin",
  "--keep-going",
  "--keep-open",
  "--fold",
  "--long",
  "--short",
  "--force",
  "--no-pause",
  "--keep-pause",
  "--despite-takeover",
  "--force-context",
  "--despite-request",
  "--active",
  "--compact",
  "--delete-secret-file",
  "--full",
  "--ignore-owner",
]);

/** Flags that are on/off for one command only: `--settle` is read's, and `notify wake --settle <sec>` takes a value. */
const COMMAND_BOOL_FLAGS = { read: new Set(["--settle"]), worktree: new Set(["--worker", "--save", "--saved", "--overlaps", "--landing"]), harness: new Set(["--trust", "--start"]) };

/** Options whose value may be left out (`store --search --pr 7`): they are then "". */
const OPTIONAL_VALUE = new Set(["--search"]);

/** Options that may be given several times; they collect into `lists` instead of `values`. */
const REPEATABLE = new Set(["attach", "sync"]);

/**
 * Options one command takes several times: `settle --thread a --thread b` (and unsettle, archive, unarchive) acts on
 * each, and `read` reads each. Given once it is a plain value, as for every other command; given again, every one
 * goes into `lists`.
 */
const ORGANIZE = new Set(["thread"]);
const COMMAND_REPEATABLE = { settle: ORGANIZE, unsettle: ORGANIZE, archive: ORGANIZE, unarchive: ORGANIZE, read: ORGANIZE };

/**
 * `compute run [flags] <command> …`: from the command's first word on, everything is its own, a `--` before it or not
 * (PowerShell drops a bare `--` on its way to a script).
 */
const startsOwnCommand = (positional) => positional[0] === "compute" && positional[1] === "run";

export function parseArgv(argv) {
  const args = [...argv];
  const positional = [];
  const flags = {};
  const values = {};
  const lists = {};
  const setValue = (name, value) => {
    if (REPEATABLE.has(name)) (lists[name] ??= []).push(value);
    else if (COMMAND_REPEATABLE[positional[0]]?.has(name) && (values[name] !== undefined || lists[name])) {
      lists[name] ??= [values[name]];
      lists[name].push(value);
      delete values[name];
    } else values[name] = value;
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (!token.startsWith("--")) {
      if (startsOwnCommand(positional)) {
        positional.push(...args.slice(i));
        break;
      }
      positional.push(token);
      continue;
    }
    const key = token;
    const toggle = TOGGLE.exec(key);
    if (toggle) {
      const [, negative, name, equals] = toggle;
      if (equals || /^(on|off|true|false)$/i.test(args[i + 1])) {
        throw new Error(`Use --${name} or --no-${name} without a value`);
      }
      if (flags[name] !== undefined && flags[name] !== !negative) {
        throw new Error(`Use only one of --${name} or --no-${name}`);
      }
      flags[name] = !negative;
      continue;
    }
    if (BOOL_FLAGS.has(key) || COMMAND_BOOL_FLAGS[positional[0]]?.has(key)) {
      flags[key.slice(2)] = true;
      continue;
    }
    const eq = key.indexOf("=");
    if (eq !== -1) {
      setValue(key.slice(2, eq), key.slice(eq + 1));
      continue;
    }
    const next = args[i + 1];
    // `--pause-at --off`, `--pause-at-weekly --off`, and `notify pause-at` / `pause-at`'s `--weekly --off`: that threshold's own off.
    if ((key === "--pause-at" || key === "--pause-at-weekly" || (key === "--weekly" && (positional[0] === "notify" || positional[0] === "pause-at"))) && next === "--off") {
      setValue(key.slice(2), "off");
      i++;
      continue;
    }
    if (next === undefined || next.startsWith("--")) {
      if (OPTIONAL_VALUE.has(key)) {
        setValue(key.slice(2), "");
        continue;
      }
      throw new Error(`Missing value for ${key}`);
    }
    setValue(key.slice(2), next);
    i++;
  }

  return { positional, flags, values, lists };
}
