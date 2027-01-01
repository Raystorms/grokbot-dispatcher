import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { wordsAfter } from "./commands.js";

/**
 * Whether an entry of a rules file (lib/harness/rules-file.js) applies to what a thread is doing. Any one trigger is
 * enough, and every condition must hold. Decides only; the caller shows, holds or blocks.
 */

/** A file glob as a regular expression: `**` crosses folders, `*` and `?` don't, `{a,b}` is either. */
function globRe(glob, insensitive) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (glob.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      re += ".*";
      i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{") re += "(?:";
    else if (c === "}") re += ")";
    else if (c === "," && /\{[^}]*$/.test(glob.slice(0, i))) re += "|";
    else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, insensitive ? "i" : "");
}

const slashes = (p) => p.replace(/\\/g, "/");

/**
 * Whether `file` (absolute) matches one of `globs`: against its path in the repository at `root`, and against its whole
 * path. A glob with no `/` matches the file's name in any folder.
 */
export function fileMatches(globs, file, root, { platform = process.platform } = {}) {
  const whole = slashes(file);
  const rel = root ? slashes(path.relative(root, file)) : whole;
  return globs.some((glob) => {
    const g = slashes(glob).replace(/^\.\//, "");
    const re = globRe(g.includes("/") ? g : `**/${g}`, platform === "win32");
    return re.test(rel) || re.test(whole);
  });
}

/** A branch glob list, `!` in front excluding: `["release/*", "!release/old"]`; only exclusions: any other branch. */
function branchMatches(globs, branch) {
  const name = branch ?? "HEAD";
  const hit = (g) => globRe(g.replace(/(?<!\*)\*(?!\*)/g, "**"), false).test(name);
  const not = globs.filter((g) => g.startsWith("!")).map((g) => g.slice(1));
  const yes = globs.filter((g) => !g.startsWith("!"));
  return !not.some(hit) && (!yes.length || yes.some(hit));
}

/** Whether `command` is one the entry names, with the words after it passing `args` and `argsNot`. */
function commandMatches(entry, command) {
  return entry.command.some((pattern) => {
    const after = wordsAfter(command, pattern);
    if (!after) return false;
    const rest = after.join(" ");
    return (!entry.args || entry.args.some((re) => re.test(rest))) && !entry.argsNot?.some((re) => re.test(rest));
  });
}

/** Whether the repository has `p`; one that starts with a star and a slash is looked for in each top folder too. */
function hasPath(root, p) {
  if (!p.startsWith("*/")) return existsSync(path.join(root, p));
  const rest = p.slice(2);
  return existsSync(path.join(root, rest)) || readdirSync(root, { withFileTypes: true }).some((e) => e.isDirectory() && existsSync(path.join(root, e.name, rest)));
}

/**
 * Whether `entry` applies to `what`: `{ start: true }`, `{ prompt }`, or an action's `{ commands, files, committed }`
 * (`committed()` reads the files a commit would take, asked only when an entry needs them).
 * @param {object} where `{ root, branch(), platform }`: the repository the action is in (`root` null outside any)
 */
export function applies(entry, what, where) {
  if (entry.platform && !entry.platform.includes(where.platform)) return false;
  if (entry.repoHas && !(where.root && entry.repoHas.some((p) => hasPath(where.root, p)))) return false;
  if (entry.branch && !branchMatches(entry.branch, where.branch())) return false;
  const isFile = (globs) => (f) => fileMatches(globs, f, where.root, where);
  return Boolean(
    (entry.start === true && what.start === true) ||
      (entry.prompt && what.prompt !== undefined && entry.prompt.some((re) => re.test(what.prompt))) ||
      (entry.command && what.commands?.some((c) => commandMatches(entry, c))) ||
      (entry.edit && what.files?.some(isFile(entry.edit))) ||
      (entry.commit && what.committed?.().some(isFile(entry.commit))),
  );
}
