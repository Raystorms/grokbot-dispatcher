import { backendStatuses } from "../../backend/status.js";
import { backendName } from "../../backend/index.js";
import { watcherStatus } from "../../watcher/supervisor.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `doctor
     Each backend (T3 Code, Claude Code, Codex): ready, not installed, needs login or
     unreachable, with a hint on how to fix it; and the watcher's status. Starts no model.`;

const SHOWN = { ready: "ready", "not-installed": "not installed", "needs-login": "needs login", unreachable: "unreachable" };

/**
 * `doctor`: whether each backend can be used (lib/backend/status.js, checked now): T3 Code, Claude Code and Codex,
 * each ready, not installed, needs a login or unreachable, with a hint on how to fix it; plus the watcher's status
 * and the backend a launch uses (`selected`). One line per backend goes to stderr. No token is read into the output,
 * and nothing a model runs in is started.
 */
export async function run(_parsed, _cmd, deps = {}) {
  const backends = await backendStatuses({ maxAgeMs: 0 }, deps);
  const err = deps.stderr ?? process.stderr;
  for (const b of backends) err.write(`${b.label}: ${SHOWN[b.state] ?? b.state}${b.detail ? ` (${b.detail})` : ""}${b.hint ? `. ${b.hint}` : ""}\n`);
  const selected = backendName();
  return {
    ok: true,
    selected,
    ready: backends.find((b) => b.backend === selected)?.state === "ready",
    backends,
    watcher: (deps.watcherStatus ?? watcherStatus)(),
  };
}
