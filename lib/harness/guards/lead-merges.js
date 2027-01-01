const DISPATCHER_RE = /(?:^|[\\/])grokbot-dispatcher(?:\.mjs|\.ps1|\.cmd)?$/i;
const MERGES = new Set(["merge", "merge-when-green"]);

/** Whether the command merges a pull request: gh, its API, or this tool. */
function mergesPr({ program, argv }) {
  const args = argv.slice(1);
  if (program === "gh") {
    if (args.includes("--disable-auto") || args.includes("--help")) return false;
    const words = args.filter((a) => !a.startsWith("-"));
    return (words.includes("pr") && words[words.indexOf("pr") + 1] === "merge") || (words.includes("api") && args.some((a) => /\/pulls\/\d+\/merge\b/.test(a)));
  }
  const at = argv.findIndex((a) => DISPATCHER_RE.test(a));
  return at !== -1 && MERGES.has(argv[at + 1]) && !args.includes("--dry-run");
}

/**
 * Only where it was said: the repository's rules have `"merge": "lead"`, or the thread's own brief says it must not merge
 * (lib/harness/brief.js). Anywhere else a thread merges its own pull request when that was meant.
 */
export const guard = {
  id: "lead-merges",
  about: "merging a pull request where the repository's rules or the thread's brief leave that to the lead",
  allow: "owner",
  check({ action, merge, session }) {
    const said = merge === "lead" ? "this repository's rules leave" : session.leadMerges ? "this thread's brief leaves" : null;
    if (!said) return null;
    const merges = action.kind === "t3" ? action.tool === "pull_request_merge" : (action.commands ?? []).some(mergesPr);
    if (!merges) return null;
    return { reason: `${said} merging to the lead.`, instead: "report the pull request as ready and stop there" };
  },
};
