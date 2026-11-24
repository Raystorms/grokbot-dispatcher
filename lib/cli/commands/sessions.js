import { listSessionOverview } from "../../sessions/overview.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `sessions [--bot <id>] [--backend <name>] [--json]
     Every bot-run thread or session across backends (every configured bot, or one
     with --bot): bot, backend, title, status (running | waiting | idle |
     taken-over | unknown), last activity, and the exact command that opens it
     live (T3: none yet; claude: claude attach <id>; codex: codex resume --remote
     unix:// <id>). --json is accepted; the output is always JSON.`;

/**
 * `sessions [--bot <id>] [--backend <name>] [--json]`: every bot-run thread or session across backends (every
 * configured bot, or one with `--bot`), its status, last activity and the exact command that opens it live
 * (lib/sessions/overview.js). `--backend` keeps only that backend's. `--json` is accepted for scripts that pass it
 * out of habit; the output is always the one JSON object every command prints.
 */
export async function run({ values }) {
  const { rows, warnings } = await listSessionOverview({ bot: values.bot, backend: values.backend });
  return { ok: true, sessions: rows, ...(warnings.length ? { warnings } : {}) };
}
