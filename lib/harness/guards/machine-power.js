const POWER = new Set(["shutdown", "reboot", "halt", "poweroff", "restart-computer", "stop-computer"]);
const SYSTEMCTL = new Set(["reboot", "poweroff", "halt", "suspend", "hibernate", "kexec"]);

/** Whether the command turns the machine off or restarts it (cancelling a planned shutdown doesn't). */
function turnsOff({ program, argv }) {
  const args = argv.slice(1);
  if (program === "shutdown") return args.length > 0 && !args.some((a) => /^(?:-c|[-/]a|-k|[-/]\?|--help)$/i.test(a));
  if (program === "systemctl") return args.some((a) => SYSTEMCTL.has(a));
  if (program === "osascript") return /\b(?:restart|shut down|log out|sleep)\b/i.test(args.join(" ")) && /system events|finder|loginwindow/i.test(args.join(" "));
  return POWER.has(program);
}

/** The machine is the owner's, and other threads run on it. */
export const guard = {
  id: "machine-power",
  about: "shutting down, restarting or sleeping the machine",
  allow: "owner",
  check({ action }) {
    if (!(action.commands ?? []).some(turnsOff)) return null;
    return {
      reason: "this turns off or restarts the machine, which ends every thread on it and the owner's own work.",
      instead: "say in your reply that a restart is needed and why, and leave it to them",
    };
  },
};
