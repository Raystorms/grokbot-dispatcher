/** The name of a program every thread, the watcher or T3 itself runs on, and nothing more (`pkill -f "node server.js"` is one server). */
const SHARED_RE = /^\^?(?:node|claude|codex|electron|t3(?:[ -]?code)?.*|grokbot-dispatcher)(?:\.exe)?[*$]?$/i;

const STOPPERS = new Set(["stop-process", "spps", "kill"]);
const LISTERS = new Set(["get-process", "gps", "ps", "pgrep", "pidof"]);

/** What narrows a list of processes down to some: `ps aux | grep node`, `Get-Process | Where-Object { $_.Name -eq 'node' }`. */
const FILTERS = new Set(["grep", "egrep", "rg", "findstr", "select-string", "sls", "where-object", "where", "?"]);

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

/** The patterns a filter keeps (`[n]ode` is node), or null for a command that is none or takes lines out (`grep -v`). */
function kept({ program, argv }) {
  const args = argv.slice(1);
  if (program === "awk") return args.map((a) => /^\/([^/]+)\//.exec(a)?.[1]).filter(Boolean);
  if (!(FILTERS.has(program) || program.startsWith("$_.")) || args.some((a) => /^(?:-[a-zA-Z]*v[a-zA-Z]*|--invert-match|\/v|-notmatch)$/i.test(a))) return null;
  return plain(args).flatMap((a) => a.replace(/\[(.)\]/g, "$1").split("|"));
}

/** The names a list was filtered by; none when a filter keeps only something more special (`grep node | grep my-server`). */
function filteredNames(commands) {
  const filters = commands.map(kept).filter((names) => names?.length);
  return filters.every((names) => names.some((n) => SHARED_RE.test(n))) ? filters.flat() : [];
}

/** Names listed by one command and killed by another: `Get-Process node | Stop-Process`, `pgrep node | xargs kill`, `kill $(pgrep node)`. */
function listedNames(commands) {
  const takesPids = ({ program, argv }) => STOPPERS.has(program) && !named(argv).length && !argv.slice(1).some((a) => /^\d+$/.test(a));
  if (!commands.some(takesPids)) return [];
  const lists = commands.filter((c) => LISTERS.has(c.program));
  return lists.length ? [...lists.flatMap((c) => [...named(c.argv), ...plain(c.argv.slice(1))]), ...filteredNames(commands)] : [];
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
