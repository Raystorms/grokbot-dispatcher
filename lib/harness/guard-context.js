import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { branchAt, checkoutAt } from "./checkout.js";
import { gitCall } from "./commands.js";
import { repoFile } from "./rules-file.js";

/**
 * What a hook looks at besides its event: the checkouts the action is in with each one's own rules, git (only when a
 * guard or rule asks), and how this tool is called in a message.
 */

const BIN = fileURLToPath(new URL("../../bin/grokbot-dispatcher.mjs", import.meta.url));
/** A git call in a hook that takes longer is given up on, and the guard that asked lets the action on. */
const GIT_TIMEOUT_MS = 2_000;
/** A repository with tens of thousands of changed files is the one with the most to lose. */
const GIT_MAX_BYTES = 256 * 1024 * 1024;

/** `args` as the command a thread runs in its shell, each one quoted so bash and PowerShell read it alike. */
export function cliCommand(args) {
  const quote = (a) => (/^[\w./:=@+-]+$/.test(a) ? a : `"${a}"`);
  return ["node", `"${BIN}"`, ...args.map(quote)].join(" ");
}

/** git's stdout in `dir`, or null when it fails, takes too long or there is no folder to run it in. */
export function runGit(args, dir) {
  if (!dir) return null;
  const r = spawnSync("git", ["--no-optional-locks", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BYTES, windowsHide: true });
  return r.status === 0 ? r.stdout : null;
}

const lines = (out) => (out ?? "").split("\0").filter(Boolean);

/** `git commit`'s flags that take the next word as their value. */
const COMMIT_VALUED = new Set(["-m", "-F", "-C", "-c", "-t", "--message", "--file", "--author", "--date", "--template", "--reuse-message", "--reedit-message", "--fixup", "--squash", "--cleanup", "--trailer", "--pathspec-from-file"]);

/** The paths a `git commit` names. A run of short flags may end in one with a value (`-am <message>`). */
function commitPaths(args) {
  const paths = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") return [...paths, ...args.slice(i + 1)];
    if (COMMIT_VALUED.has(args[i]) || /^-[a-zA-Z]+[mFCct]$/.test(args[i])) i++;
    else if (!args[i].startsWith("-")) paths.push(args[i]);
  }
  return paths;
}

/**
 * The files the `git commit` in `commands` would take, as absolute paths: what is staged, and, when the same line also
 * adds files (`git add … && git commit`, `commit -a`), what is changed, as it may be added by then.
 */
function committedFiles(commands, git) {
  const calls = commands.map(gitCall).filter(Boolean);
  const commit = calls.find((c) => c.sub === "commit");
  const root = commit && checkoutAt(commit.dir)?.root;
  if (!root) return [];
  const all = commit.args.some((a) => a === "--all" || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a));
  const named = commitPaths(commit.args);
  const adds = calls.filter((c) => c.sub === "add" && checkoutAt(c.dir)?.root === root);
  const files = lines(git(["diff", "--cached", "--name-only", "-z", "--diff-filter=d"], root));
  if (all) files.push(...lines(git(["diff", "--name-only", "-z", "--diff-filter=d"], root)));
  // Paths given to the commit itself are taken as they are now, staged or not.
  if (named.length) files.push(...lines(git(["diff", "HEAD", "--name-only", "-z", "--diff-filter=d", "--", ...named], commit.dir)));
  for (const add of adds) {
    const paths = add.args.filter((a) => !a.startsWith("-"));
    files.push(...lines(git(["ls-files", "-z", "--full-name", "--modified", "--others", "--exclude-standard", "--", ...paths], paths.length ? add.dir : root)));
  }
  return [...new Set(files)].map((f) => `${root}/${f}`);
}

/**
 * The places an event's rules come from: for a prompt or a session's start, the folder's checkout; for an action, the
 * checkout of each file it writes and each folder it runs in (a thread may work in another repository than it started in),
 * and the session's own when that leaves none. Each is `{ checkout, file }`, `file` the repository's rules (or null).
 */
export function placesOf(event) {
  const { action } = event;
  const own = checkoutAt(event.cwd);
  const dirs = action ? [...(action.files ?? []), ...(action.commands ?? []).map((c) => c.dir)] : [];
  const found = dirs.map(checkoutAt).filter(Boolean);
  const outside = !action || !found.length || (action.files ?? []).some((f) => !checkoutAt(f));
  const byRoot = new Map([...found, ...(outside && own ? [own] : [])].map((c) => [c.root, c]));
  return [...byRoot.values()].map((checkout) => ({ checkout, file: repoFile(checkout) }));
}

/** What a place's entries are matched against (lib/harness/match.js `applies`): `{ what, where }`. */
export function matchInput(event, place, { git = runGit, platform = process.platform } = {}) {
  const { action } = event;
  const root = place?.checkout.root ?? null;
  const here = (dir) => !root || !dir || (checkoutAt(dir) ?? checkoutAt(event.cwd))?.root === root;
  const commands = action?.commands?.filter((c) => here(c.dir));
  let committed;
  let branch;
  return {
    where: { root, platform, branch: () => (branch ??= place ? branchAt(place.checkout) : null) },
    what: {
      ...(event.event === "start" ? { start: true } : {}),
      ...(event.event === "prompt" ? { prompt: event.prompt } : {}),
      ...(commands?.length ? { commands, committed: () => (committed ??= committedFiles(commands, git)) } : {}),
      ...(action && action.kind !== "read" && action.files ? { files: action.files.filter((f) => here(f)) } : {}),
    },
  };
}

/** The view a guard in lib/harness/guards/ decides on (its fields are listed in lib/harness/guards/index.js). */
export function guardView(event, { session, places, git = runGit, env = process.env }) {
  return {
    action: event.action,
    session,
    sessionId: event.sessionId,
    env,
    git,
    checkout: checkoutAt(event.cwd),
    merge: places.some((p) => p.file?.merge === "lead") ? "lead" : null,
    cli: cliCommand,
  };
}
