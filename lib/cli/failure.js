import { KNOWN_ERROR_CODES } from "./output.js";
import { redactSecrets } from "../redact.js";

export const HELP_HINT = 'Run "grokbot-dispatcher --help" for every command, or "grokbot-dispatcher help <command>" for one.';

/** The commands that take `--attach` (next passes it to the launch of the next thread). */
export const ATTACH_COMMANDS = new Set(["launch", "next", "send"]);
export const ATTACH_ONLY = "--attach works with launch, next and send only";

/**
 * The fields a failed command's JSON carries besides `ok: false` and its redacted `error`: a known `code`, its `hint`,
 * `worktreePath` and `details` (a refusal's own JSON: gate's checks, sync's holders), and a launch's prepared worktree.
 */
export function failureFields(e) {
  // A launch that failed after grokbot-dispatcher prepared a worktree: name it and how to retry into it.
  const prepared = e?.preparedWorktree ?? {};
  const known = KNOWN_ERROR_CODES.has(e?.code);
  return {
    ...(known ? { code: e.code } : {}),
    ...(known && typeof e.hint === "string" ? { hint: redactSecrets(e.hint) } : {}),
    ...(known && typeof e.worktreePath === "string" ? { worktreePath: e.worktreePath } : {}),
    // A refusal's own fields, JSON the command built; never free text from elsewhere.
    ...(known && e.details && typeof e.details === "object" && !Array.isArray(e.details) ? e.details : {}),
    ...prepared,
  };
}
