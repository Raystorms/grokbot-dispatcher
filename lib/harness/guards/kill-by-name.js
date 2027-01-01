/** The name of a program every thread, the watcher or T3 itself runs on, and nothing more (`pkill -f "node server.js"` is one server). */
const SHARED_RE = /^\^?(?:node|claude|codex|electron|t3(?:[ -]?code)?.*|grokbot-dispatcher)(?:\.exe)?[*$]?$/i;

/** The process names a command would kill, whatever started them; none when it kills by pid. */
function names({ program, argv }) {
  const args = argv.slice(1);
  if (program === "killall" || program === "pkill") return args.filter((a) => !a.startsWith("-"));
  if (program === "taskkill") return args.filter((_, i) => /^[-/]im$/i.test(args[i - 1] ?? ""));
  if (program === "stop-process" || program === "spps") return args.filter((_, i) => /^-(?:name|processname)$/i.test(args[i - 1] ?? "")).flatMap((a) => a.split(","));
  return [];
}

/** `killall node` stops every thread on the machine, not the one server someone meant. */
export const guard = {
  id: "kill-by-name",
  about: "killing node, claude, codex or T3 processes by name",
  allow: "owner",
  check({ action }) {
    const hit = (action.commands ?? []).flatMap(names).find((n) => SHARED_RE.test(n));
    if (!hit) return null;
    return {
      reason: `every thread, the watcher and T3 itself run on these processes, so stopping "${hit}" by name stops all of them.`,
      instead: "find the one process you started (by its port or its command line) and stop it by pid",
    };
  },
};
