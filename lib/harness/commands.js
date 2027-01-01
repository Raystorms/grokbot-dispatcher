import { homedir } from "node:os";
import path from "node:path";
import { expandHome } from "../paths.js";
import { programName, splitCommand } from "./shell.js";

/**
 * What a shell command line does, for the guards and rules: each command it runs with the folder it runs in, git's
 * subcommand and arguments past its global options, and whether a command matches a rule's words (`gh pr create`).
 */

const CD = new Set(["cd", "chdir", "pushd", "set-location", "sl", "push-location"]);

/** A path only known at run time: it has a variable or a wildcard in it. */
const isOpen = (p) => /[$*?]|%\w+%/.test(p);

/**
 * `to`, as a command in `dir` names it, as a whole path; null when it is only known at run time. On Windows Git Bash
 * writes `C:\x` as `/c/x`.
 */
export function pathIn(dir, to, platform = process.platform) {
  const win = platform === "win32";
  const p = win ? path.win32 : path;
  const own = expandHome(win ? to.replace(/^\/(?:cygdrive\/)?([a-zA-Z])(?=\/|$)/, "$1:/") : to);
  if (isOpen(own)) return null;
  return p.isAbsolute(own) ? p.normalize(own) : dir === null ? null : p.resolve(dir, own);
}

/** `dir` after a `cd` to `to`; null when that is only known at run time (a variable, `cd -`). */
function moved(dir, to, platform) {
  if (to === undefined || to === "~") return homedir();
  return to === "-" ? null : pathIn(dir, to, platform);
}

/**
 * The commands `text` runs, each `{ program, argv, env, writes, dir }`: `program` is the name rules use, `dir` the folder
 * it runs in (null when a `cd` before it can't be followed). A `cd` inside a subshell ends with it.
 */
export function commandsIn(text, { shell, cwd, platform = process.platform }) {
  const dirs = [cwd];
  const out = [];
  for (const { argv, env, writes, depth } of splitCommand(text, { shell })) {
    while (dirs.length <= depth) dirs.push(dirs.at(-1));
    dirs.length = depth + 1;
    const program = programName(argv[0]);
    if (CD.has(program)) {
      dirs[depth] = moved(dirs[depth], argv.slice(1).find((w) => !w.startsWith("-") || w === "-"), platform);
      continue;
    }
    out.push({ program, argv, env, writes, dir: dirs[depth] });
  }
  return out;
}

/** Git's global options that take a value as the next word. */
const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path"]);

/**
 * A git command as `{ sub, args, dir, config }`, or null when the command isn't git: `args` are the words after the
 * subcommand, `dir` the folder after `-C`, `config` the `-c` values.
 */
export function gitCall({ program, argv, dir }, platform = process.platform) {
  if (program !== "git") return null;
  const config = [];
  let at = dir;
  let i = 1;
  for (; i < argv.length && argv[i].startsWith("-"); i++) {
    if (!GIT_VALUED.has(argv[i])) continue;
    const value = argv[++i];
    if (argv[i - 1] === "-C") at = moved(at, value, platform);
    if (argv[i - 1] === "-c") config.push(value ?? "");
  }
  return { sub: argv[i] ?? "", args: argv.slice(i + 1), dir: at, config };
}

/** `word` against one word of a rule, where `*` stands for any run of characters. */
function wordMatches(pattern, word) {
  if (!pattern.includes("*")) return pattern === word;
  const re = pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${re}$`).test(word);
}

/**
 * Whether `words` from `at` starts with the rule's `pattern` words, flags (and a flag's value) before or between them
 * skipped. Returns where the words after the match start, or -1.
 */
function matchFrom(pattern, words, at) {
  if (!pattern.length) return at;
  const word = words[at];
  if (word === undefined) return -1;
  if (wordMatches(pattern[0], word)) return matchFrom(pattern.slice(1), words, at + 1);
  if (!word.startsWith("-")) return -1;
  const next = matchFrom(pattern, words, at + 1);
  return next !== -1 || word.includes("=") ? next : matchFrom(pattern, words, at + 2);
}

/**
 * The words a command has after the ones a rule names (`gh pr create` against `gh -R o/r pr create --fill` leaves
 * `--fill`), or null when it is another command. The first word is the program, in any case and with or without its
 * folder and `.exe`.
 */
export function wordsAfter(command, pattern) {
  const [program, ...rest] = pattern.trim().split(/\s+/);
  if (!wordMatches(program.toLowerCase(), command.program)) return null;
  const git = gitCall(command);
  const words = git ? [git.sub, ...git.args] : command.argv.slice(1);
  const end = matchFrom(rest, words, 0);
  return end === -1 ? null : words.slice(end);
}
