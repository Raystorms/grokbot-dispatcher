import { listSessionOverview } from "../../sessions/overview.js";

/**
 * `sessions [--bot <name>] [--backend <name>] [--json]`: every bot-run thread or session across backends (every
 * configured bot, or one with `--bot`), its status, last activity and the exact command that opens it live
 * (lib/sessions/overview.js). `--backend` keeps only that backend's. `--json` is accepted for scripts that pass it
 * out of habit; the output is always the one JSON object every command prints.
 */
export async function run({ values }) {
  const { rows, warnings } = await listSessionOverview({ bot: values.bot, backend: values.backend });
  return { ok: true, sessions: rows, ...(warnings.length ? { warnings } : {}) };
}
