/** The name of a program every thread, the watcher or T3 itself runs on, and nothing more (`pkill -f "node server.js"` is one server). */
const SHARED_RE = /^\^?(?:node|claude|codex|electron|t3(?:[ -]?code)?.*|grokbot-dispatcher)(?:\.exe)?[*$]?$/i;

const STOPPERS = new Set(["stop-process", "spps", "kill"]);
const LISTERS = new Set(["get-process", "gps", "ps", "pgrep", "pidof"]);

/** The words after a flag that names processes (`-Name node,claude`). */
const named = (args) => args.filter((_, i) => /^-(?:name|processname)$/i.test(args[i - 1] ?? "")).flatMap((a) => a.split(","));
const plain = (args) => args.filter((a) => !a.startsWith("-")).flatMap((a) => a.split(","));

/** The process names a command would kill, whatever started them; none when it kills by pid. */
function names({ program, argv }) {
  const args = argv.slice(1);
  if (program === "killall" || program === "pkill") return plain(args);
  // Git Bash needs the slash twice (`//IM`).
  if (program === "taskkill") return args.filter((_, i) => /^(?:-|\/{1,2})im$/i.test(args[i - 1] ?? ""));
  return STOPPERS.has(program) ? named(args) : [];
}

/** Names listed by one command and killed by another: `Get-Process node | Stop-Process`, `pgrep node | xargs kill`, `kill $(pgrep node)`. */
function listedNames(commands) {
  const takesPids = ({ program, argv }) => STOPPERS.has(program) && !named(argv).length && !argv.slice(1).some((a) => /^\d+$/.test(a));
  if (!commands.some(takesPids)) return [];
  return commands.filter((c) => LISTERS.has(c.program)).flatMap((c) => [...named(c.argv), ...plain(c.argv.slice(1))]);
}

/** `killall node` stops every thread on the machine, not the one server someone meant. */
export const guard = {
  id: "kill-by-name",
  about: "killing node, claude, codex or T3 processes by name",
  allow: "owner",
  check({ action }) {
    const commands = action.commands ?? [];
    const hit = [...commands.flatMap(names), ...listedNames(commands)].find((n) => SHARED_RE.test(n));
    if (!hit) return null;
    return {
      reason: `every thread, the watcher and T3 itself run on these processes, so stopping "${hit}" by name stops all of them.`,
      instead: "find the one process you started (by its port or its command line) and stop it by pid",
    };
  },
};
