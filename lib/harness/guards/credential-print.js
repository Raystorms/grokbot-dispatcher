import path from "node:path";
import { readText } from "../../json-store.js";
import { checkoutAt } from "../checkout.js";
import { gitCall, pathIn } from "../commands.js";

/** Programs that put a file's text in front of the thread. */
const PRINTERS = new Set(["cat", "bat", "head", "tail", "less", "more", "nl", "tac", "sed", "awk", "grep", "egrep", "rg", "cut", "strings", "xxd", "od", "jq", "diff", "type", "get-content", "gc", "select-string", "sls"]);
/** grep and rg with one of these print no matching line. */
const QUIET_RE = /^(?:-[a-zA-Z]*[qcl][a-zA-Z]*|--quiet|--count|--files-with-matches)$/;
const GREPS = new Set(["grep", "egrep", "rg"]);

/** Files that hold a sign-in or key and nothing a thread needs to read. */
const SECRET_RE = [
  /(?:^|\/)\.git-credentials$/,
  /(?:^|\/)\.netrc$/,
  /(?:^|\/)\.claude[^/]*\/\.credentials\.json$/,
  /(?:^|\/)\.codex[^/]*\/auth\.json$/,
  /(?:^|\/)\.t3\/userdata\/secrets(?:\/|$)/,
  /(?:^|\/)\.grokbot-dispatcher\/(?:notify\.json|[^/]*\.token)$/,
];
const LFS_CONFIG_RE = /(?:^|[/:])\.lfsconfig$/;
/** A URL with a user and password in it. */
const URL_LOGIN_RE = /:\/\/[^\s/@]+@/;

/** The LFS config `file` has a credential in its URL (many have none, and may be read). */
const hasLogin = (file) => URL_LOGIN_RE.test(readText(file) ?? "");
/** The one at the root of the checkout `dir` is in. */
const lfsHasLogin = (dir) => {
  const root = checkoutAt(dir)?.root;
  return Boolean(root) && hasLogin(path.join(root, ".lfsconfig"));
};

const slashes = (p) => p.replace(/\\/g, "/");

/** What the guard says; the file's own text never goes into it. */
function found(what) {
  return {
    reason: `${what} holds a credential, and anything printed here stays in the thread's transcript.`,
    instead: LFS_CONFIG_RE.test(what)
      ? "list its keys without their values: `git config -f .lfsconfig --name-only --list`"
      : "use the tool that reads it for you, or check that it exists without printing it",
  };
}

/** `word`, a file as it was typed in `dir`: what it stands for decides, and its own text when that can't be told. */
function printedFile(word, dir, platform) {
  const whole = pathIn(dir, word, platform);
  const names = [slashes(word), ...(whole ? [slashes(whole)] : [])];
  if (names.some((f) => SECRET_RE.some((re) => re.test(f)))) return found(names[0]);
  return whole && LFS_CONFIG_RE.test(slashes(whole)) && hasLogin(whole) ? found(".lfsconfig") : null;
}

/** `git config`'s flags that take the next word as their value. */
const CONFIG_VALUED = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment", "--value", "--url"]);

/** Whether a `git config` prints a value: one that sets, adds, removes or edits prints none. */
function readsConfig(args) {
  if (args.some((a) => /^(?:--get|--list|-l$)/.test(a))) return true;
  if (args.some((a) => /^(?:--(?:unset|add|replace|remove-section|rename-section|edit)|-e$)/.test(a))) return false;
  const words = args.filter((a, i) => !a.startsWith("-") && !CONFIG_VALUED.has(args[i - 1]));
  if (/^(?:get|list)$/.test(words[0])) return true;
  return words.length === 1 && !/^(?:set|unset|edit)$/.test(words[0]);
}

/** git's own ways to print the LFS URL. */
function gitPrints(command, sessionDir) {
  const call = gitCall(command);
  if (!call || !lfsHasLogin(call.dir ?? sessionDir)) return null;
  const { sub, args } = call;
  const ofConfig = args.some((a) => LFS_CONFIG_RE.test(slashes(a)));
  const named = args.includes("--name-only") || args.includes("--stat") || args.includes("--name-status");
  const traced = Object.keys(command.env).some((k) => /^GIT_(?:TRACE|CURL_VERBOSE|TRANSFER_TRACE)/.test(k));
  const config = sub === "config" && !named && readsConfig(args) && (ofConfig || args.some((a) => /^(?:lfs\.|remote\..*lfs)/i.test(a)));
  const shows = /^(?:show|cat-file|diff|log|blame|grep)$/.test(sub) && ofConfig && !named;
  const lfsEnv = sub === "lfs" && args[0] === "env";
  return config || shows || lfsEnv || traced ? found(".lfsconfig") : null;
}

/** Keys and sign-ins stay out of transcripts, where they can't be taken back. */
export const guard = {
  id: "credential-print",
  about: "printing a file that holds a credential (an LFS URL with a login in it, sign-in and key files)",
  allow: "owner",
  check({ action, checkout }) {
    const own = checkout?.root ?? null;
    if (action.kind === "read") return action.files.map((f) => printedFile(f, own)).find(Boolean) ?? null;
    for (const command of action.commands ?? []) {
      const git = gitPrints(command, own);
      if (git) return git;
      if (!PRINTERS.has(command.program)) continue;
      const args = command.argv.slice(1);
      if (GREPS.has(command.program) && args.some((a) => QUIET_RE.test(a))) continue;
      const hit = args.map((a) => printedFile(a, command.dir ?? own, command.platform)).find(Boolean);
      if (hit) return hit;
    }
    return null;
  },
};
