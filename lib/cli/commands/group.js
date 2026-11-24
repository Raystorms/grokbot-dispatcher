import { fail } from "../output.js";
import { botThreads, getThread, patchThread } from "../../state/thread-store.js";
import { groupKey, parseGroupName } from "../../wake/group.js";
import { botAndThread, botAndThreadIds } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `group --bot <id> --thread <id> (--name <name> | --off)
     Links the bot's thread into a wake group (or takes it out). A member's completed
     wake waits while another member still works; the last one's wake carries every
     held result (group.members). Questions, approvals and failures still wake at once.`;

export function validateArgs(parsed, cmd) {
  const { values, flags } = parsed;
  if (Boolean(flags.off) === Boolean(values.name)) fail("group requires --name <name> or --off (one of them)");
  if (!flags.off) parseGroupName(values.name);
  return botAndThreadIds(cmd, parsed);
}

/**
 * `group --bot <id> --thread <id> (--name <name> | --off)`: put one of the bot's own threads in a wake group, or take it
 * out (lib/wake/group.js). Only the bot's own threads: the watcher only wakes a bot for those. Names the group's
 * active members, this one included, so the bot sees what it linked.
 */
export async function run(parsed, cmd) {
  const { values, flags } = parsed;
  if (Boolean(flags.off) === Boolean(values.name)) fail("group requires --name <name> or --off (one of them)");
  // Checked before the thread is looked up: a bad name changes nothing.
  const group = flags.off ? null : parseGroupName(values.name);
  const { bot, threadId } = await botAndThread(cmd, parsed);
  const rec = getThread(threadId);
  if (!rec || rec.bot.toLowerCase() !== String(bot).toLowerCase()) {
    fail(`Thread "${threadId}" is not one of this bot's threads: only those can be in its wake groups`);
  }
  const was = typeof rec.group === "string" ? rec.group : null;
  patchThread(threadId, { group });
  const key = group ? groupKey(bot, group) : null;
  const members = key
    ? botThreads(bot)
        .filter((t) => t.state === "active" && typeof t.group === "string" && groupKey(t.bot, t.group) === key)
        .map((t) => t.threadId)
    : [];
  // Names match case-insensitively: `Build` over `build` is the same group, nothing left.
  const left = was && groupKey(bot, was) !== key ? was : null;
  return { ok: true, threadId, group, ...(left ? { left } : {}), ...(group ? { members } : {}) };
}
