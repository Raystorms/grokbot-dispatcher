import { fileURLToPath } from "node:url";
import { dataDir } from "../../paths.js";
import { envName } from "../../env.js";

/**
 * The per-run settings a bot's Claude Code session is started with (`claude --bg --settings <json>`): hooks
 * that run this grokbot-dispatcher's `hook` command for each event the watcher needs, so the session's turns
 * wake the bot. Nothing in the user's own settings files changes; the CLI saves these with the session, so a
 * resumed session (`--resume <id> --bg`) keeps them.
 *
 * Each hook is exec form (`command` + `args`, no shell): `node <bin/grokbot-dispatcher.mjs> hook --backend
 * claude --event <kind>`, the same on every platform (`node` is a real executable on Windows too). The data
 * folder is passed in the settings' `env` block, so the hook writes to the same folder this process uses,
 * whatever environment the CLI's background service gives its sessions. The same block sets GROKBOT_DISPATCHER_THREAD,
 * which tells `merge` it runs inside a dispatched thread (lib/repo/thread-guard.js): a thread never merges its own PR.
 */

const BIN = fileURLToPath(new URL("../../../bin/grokbot-dispatcher.mjs", import.meta.url));

/** Claude Code hook event -> the hook command's event kind (lib/sessions/hook-events.js HOOK_EVENTS). */
export const HOOKS = Object.freeze({
  UserPromptSubmit: "prompt-submitted",
  PermissionRequest: "approval-requested",
  Stop: "turn-ended",
  // A turn that ended on an API error (a usage limit, an outage): its last message is the error text.
  StopFailure: "turn-ended",
  SessionEnd: "session-ended",
});

/** How a hook's turn ended, when not `completed` (the hook command's `--outcome`, lib/sessions/hook-events.js TURN_OUTCOMES). */
const OUTCOMES = Object.freeze({ StopFailure: "failed" });

/** Seconds a hook may take. SessionEnd's budget is 1.5 s unless a hook asks for more. */
const HOOK_TIMEOUT_SEC = 10;

/**
 * The settings object.
 * @param {{ backend?: string, nodePath?: string, binPath?: string, home?: string }} [opts]
 */
export function sessionSettings({ backend = "claude", nodePath = process.execPath, binPath = BIN, home = dataDir() } = {}) {
  const hooks = {};
  for (const [event, kind] of Object.entries(HOOKS)) {
    hooks[event] = [
      {
        hooks: [
          {
            type: "command",
            command: nodePath,
            args: [binPath, "hook", "--backend", backend, "--event", kind, ...(OUTCOMES[event] ? ["--outcome", OUTCOMES[event]] : [])],
            timeout: HOOK_TIMEOUT_SEC,
          },
        ],
      },
    ];
  }
  return { env: { [envName("HOME")]: home, [envName("THREAD")]: backend }, hooks };
}
