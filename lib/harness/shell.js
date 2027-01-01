import { scanPosix, scanPowerShell } from "./shell-scan.js";

/**
 * Splits a shell command line into the commands it runs, so a guard or rule can look at `git push --force` without being
 * fooled by a commit message, a heredoc or a comment that only mentions it. It reads POSIX shells and PowerShell well
 * enough for that: quotes, separators, subshells, `$(…)`, heredocs (lib/harness/shell-scan.js), and here wrappers
 * (`sudo`, `env`, `timeout`, this tool's own `compute run`, …) and nested shells (`bash -c "…"`, `pwsh -Command "…"`). It is a guardrail, not a sandbox:
 * a command built at run time (a variable, a script file) is not seen. Pure: no I/O.
 */

/** Longer text is not read at all (a pasted file, not a command someone typed). */
const MAX_COMMAND = 64 * 1024;
const MAX_NESTING = 4;
/** Keywords, assignments and wrappers taken off one command, at most. */
const MAX_WRAPPERS = 12;

/** Words that only introduce the command after them. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "time", "{", "}", "fi", "done", "esac"]);

/** Programs that run the command given to them, with their flags that take a value of their own. */
const WRAPPERS = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-T", "-U"],
  doas: ["-u", "-C"],
  env: ["-u", "-C", "-S", "--unset", "--chdir"],
  command: [],
  builtin: [],
  exec: ["-a"],
  nohup: [],
  nice: ["-n"],
  ionice: ["-c", "-n", "-p"],
  stdbuf: ["-i", "-o", "-e"],
  setsid: [],
  caffeinate: ["-t", "-w"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  gtimeout: ["-s", "-k", "--signal", "--kill-after"],
  xargs: ["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a"],
  wsl: ["-d", "-u", "--distribution", "--user", "--cd"],
};
/** Wrappers whose first plain argument is a duration, not the command. */
const TIMED = new Set(["timeout", "gtimeout"]);
/** This tool's CLI, by any of its names. */
export const DISPATCHER_RE = /(?:^|[\\/])grokbot-dispatcher(?:\.mjs|\.ps1|\.cmd)?$/i;
/** `compute run`'s flags that take a value (lib/cli/commands/compute.js). */
const QUEUE_VALUED = ["--kind", "--minutes", "--label", "--output", "--cpu", "--ram", "--gpu", "--disk", "--max-wait"];
const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const POWERSHELLS = new Set(["pwsh", "powershell"]);

/** A program as rules name it: its file name in lower case, without a Windows extension. */
export function programName(word) {
  const base = String(word ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  return base.replace(/\.(?:exe|cmd|bat|ps1|com)$/i, "").toLowerCase();
}

/**
 * The commands `text` runs, in order: `{ argv, env, writes, scope }`. `argv[0]` is the program as written, `env` its
 * leading `NAME=value` words, `writes` the files its output is redirected to, `scope` the shell it runs in (`""`, `/1` for
 * a subshell, `/1/2` for one in that): a `cd` there ends with it. A text that is too long gives none.
 * @param {string} text
 * @param {{ shell?: "posix" | "powershell" }} [opts]
 * @returns {{ argv: string[], env: Record<string, string>, writes: string[], scope: string }[]}
 */
export function splitCommand(text, { shell = "posix" } = {}) {
  if (typeof text !== "string" || text.length > MAX_COMMAND) return [];
  let last = 0;
  return read(text, { shell, scope: "", nesting: 0, next: () => ++last });
}

function read(text, { shell, scope, nesting, next }) {
  if (nesting > MAX_NESTING) return [];
  const found = shell === "powershell" ? scanPowerShell(text) : scanPosix(text, next);
  return found.flatMap((part) =>
    part.nested !== undefined
      ? read(part.nested, { shell, scope: scope + part.scope, nesting: nesting + 1, next })
      : unwrap(part, { shell, scope: scope + part.scope, nesting, next }),
  );
}

/** One scanned command with its keywords, assignments and wrappers taken off; a nested shell's script is read in its place. */
function unwrap({ words, writes, heredoc }, { shell, scope, nesting, next }) {
  const inner = ({ script, as }) => read(script, { shell: as, scope: `${scope}/${next()}`, nesting: nesting + 1, next });
  const env = {};
  let argv = [...words];
  for (let n = 0; n < MAX_WRAPPERS; n++) {
    argv = leadingWordsOff(argv, env, shell);
    if (!argv.length) break;
    const name = programName(argv[0]);
    const script = nestedScript(name, argv, heredoc, shell);
    if (script) return inner(script);
    const queued = queuedCommand(argv);
    if (queued) {
      argv = queued;
      continue;
    }
    if (!Object.hasOwn(WRAPPERS, name)) {
      if (name === "start-process" || name === "saps") argv = startProcess(argv);
      break;
    }
    argv = afterFlags(argv.slice(1), WRAPPERS[name]);
    if (TIMED.has(name)) argv = argv.slice(1);
  }
  return argv.length || writes.length ? [{ argv, env, writes, scope }] : [];
}

/** The command `grokbot-dispatcher compute run [flags] -- <command>` runs when its turn comes, or null for any other. */
function queuedCommand(argv) {
  const at = argv.findIndex((w) => DISPATCHER_RE.test(w));
  if (at === -1 || at > 1 || argv[at + 1] !== "compute" || argv[at + 2] !== "run") return null;
  const rest = afterFlags(argv.slice(at + 3), QUEUE_VALUED);
  return rest.length ? rest : null;
}

/** `argv` past keywords, PowerShell's call operator or `$x =`, and `NAME=value` words (collected into `env`). */
function leadingWordsOff(argv, env, shell) {
  let rest = argv;
  while (rest.length && KEYWORDS.has(rest[0])) rest = rest.slice(1);
  if (shell === "powershell") {
    if (rest[0] === ".") rest = rest.slice(1);
    if (/^\$[\w:]+$/.test(rest[0] ?? "") && rest[1] === "=") rest = rest.slice(2);
  }
  for (let m; rest.length && (m = /^([A-Za-z_]\w*)=(.*)$/s.exec(rest[0])); rest = rest.slice(1)) env[m[1]] = m[2];
  return rest;
}

/** The script a shell (or `eval`) is given to run, `{ script, as }`, or null when this command is not that. */
function nestedScript(name, argv, heredoc, shell) {
  const flagAt = (re) => argv.findIndex((w, i) => i > 0 && re.test(w));
  if (name === "eval") return { script: argv.slice(1).join(" "), as: shell };
  if (POSIX_SHELLS.has(name)) {
    const at = flagAt(/^-[a-z]*c$/i);
    if (at > 0 && argv[at + 1] !== undefined) return { script: argv[at + 1], as: "posix" };
    if (heredoc !== undefined && argv.slice(1).every((w) => w.startsWith("-"))) return { script: heredoc, as: "posix" };
  }
  if (POWERSHELLS.has(name)) {
    const at = flagAt(/^-c(?:ommand)?$/i);
    if (at > 0) return { script: argv.slice(at + 1).join(" "), as: "powershell" };
  }
  if (name === "cmd") {
    const at = flagAt(/^\/[ck]$/i);
    if (at > 0) return { script: argv.slice(at + 1).join(" "), as: "posix" };
  }
  return null;
}

/** `args` past the leading flags (and the values of those in `valued`). */
function afterFlags(args, valued) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (args[i] === "--" || args[i] === "-e" || args[i] === "--exec") return args.slice(i + 1);
    i += valued.includes(args[i]) ? 2 : 1;
  }
  return args.slice(i);
}

/** `Start-Process <program> -ArgumentList a,b` as the command it starts. */
function startProcess(argv) {
  const plain = [];
  let args = [];
  for (let i = 1; i < argv.length; i++) {
    if (/^-Arg(?:ument(?:List)?|s)$/i.test(argv[i])) args = (argv[++i] ?? "").split(/[,\s]+/).filter(Boolean);
    else if (/^-FilePath$/i.test(argv[i])) plain.unshift(argv[++i] ?? "");
    else if (/^-(?:WorkingDirectory|Verb|WindowStyle|Redirect\w+)$/i.test(argv[i])) i++;
    else if (!argv[i].startsWith("-")) plain.push(argv[i]);
  }
  return plain.length ? [...plain, ...args] : argv;
}
