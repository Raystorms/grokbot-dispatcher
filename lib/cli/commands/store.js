import { THREAD_STATES, listThreads, storeSummary } from "../../state/thread-store.js";
import { botDisplayName } from "../../state/bots.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `store [--check]
     What the thread store holds: Active and Settled threads in total, per backend
     and per bot, its files and the migration that filled it.
store --search [<text>] [--state active|settled] [--bot <id>] [--backend <name>]
      [--branch <name>] [--pr <link|number>] [--id <prefix>] [--title <words>] [--limit <n>]
     The stored threads matching every filter, newest first (no backend is asked).`;

const LIST_FILTERS = ["search", "state", "bot", "backend", "branch", "pr", "id", "title", "limit"];

/**
 * `store [--check]`: what the thread store holds (lib/state/thread-store.js): counts in total, per backend and per bot
 * (each bot's per backend), Active and Settled, plus its files and the migrations that filled it.
 * `store --search <text> [--state active|settled] [--bot <id>] [--backend <name>] [--branch <name>] [--pr <link or
 * number>] [--id <prefix>] [--title <words>] [--limit <n>]`: the matching threads, newest first.
 */
export async function run({ values, flags }) {
  const listing = LIST_FILTERS.some((k) => values[k] !== undefined);
  if (!listing || flags.check) {
    const summary = storeSummary();
    for (const [bot, counts] of Object.entries(summary.byBot)) counts.botName = botDisplayName(bot);
    return { ok: true, check: true, ...summary };
  }
  if (values.state !== undefined && !THREAD_STATES.includes(values.state) && values.state !== "all") {
    throw new Error(`--state is one of ${THREAD_STATES.join(", ")} or all`);
  }
  let limit;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit takes a whole number of at least 1");
  }
  const threads = listThreads({
    text: values.search,
    state: values.state,
    bot: values.bot,
    backend: values.backend,
    branch: values.branch,
    pr: values.pr,
    idPrefix: values.id,
    title: values.title,
    limit,
    newestFirst: true,
  });
  return { ok: true, count: threads.length, threads };
}
