import { isDeepStrictEqual } from "node:util";
import { isOurs } from "./hooks.js";

/**
 * Puts the harness's hook groups into a CLI's settings, or takes them out, leaving everything else as it is. Pure.
 *
 * A group of ours is replaced where it stands and a new one goes after the user's own, so no other hook changes its
 * place: Codex knows a hook it trusts by that.
 */

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** The groups of `event` in `settings`; throws when what is there isn't in the CLI's format, so it is never overwritten. */
function groupsOf(settings, event) {
  const groups = settings.hooks?.[event];
  if (groups === undefined) return [];
  if (!Array.isArray(groups)) throw new Error(`\`hooks.${event}\` is not a list`);
  return groups;
}

const handlersOf = (group) => (Array.isArray(group?.hooks) ? group.hooks : []);
const allOurs = (group) => handlersOf(group).length > 0 && handlersOf(group).every(isOurs);

/** One event's groups with ours as `wanted`: replaced in place, added at the end, or dropped. A handler of ours someone moved into a group of theirs goes. */
function mergeEvent(groups, wanted) {
  const queue = [...wanted];
  const out = [];
  for (const group of groups) {
    if (allOurs(group)) {
      if (queue.length) out.push(queue.shift());
    } else if (handlersOf(group).some(isOurs)) out.push({ ...group, hooks: handlersOf(group).filter((h) => !isOurs(h)) });
    else out.push(group);
  }
  return [...out, ...queue];
}

/**
 * `settings` with exactly the `wanted` hooks of ours (`[event, group]` pairs; none: all of ours taken out), and `moved`:
 * the events where a hook of the user's own changed its place.
 * @returns {{ settings: object, changed: boolean, moved: string[] }}
 */
export function withHooks(settings, wanted) {
  if (!isObject(settings)) throw new Error("it is not a JSON object");
  if (settings.hooks !== undefined && !isObject(settings.hooks)) throw new Error("`hooks` is not an object");
  const hooks = { ...settings.hooks };
  const moved = [];
  for (const event of new Set([...Object.keys(hooks), ...wanted.map(([name]) => name)])) {
    const before = groupsOf(settings, event);
    const after = mergeEvent(before, wanted.filter(([name]) => name === event).map(([, group]) => group));
    if (before.some((g, i) => !handlersOf(g).some(isOurs) && after[i] !== g)) moved.push(event);
    if (after.length || (event in hooks && !before.length)) hooks[event] = after;
    else delete hooks[event];
  }
  const next = { ...settings, hooks };
  if (!Object.keys(hooks).length && !(settings.hooks && !Object.keys(settings.hooks).length)) delete next.hooks;
  return { settings: next, changed: !isDeepStrictEqual(next, settings), moved };
}

/** `"installed"`, `"outdated"` (some of ours, not as they should be) or `"absent"`. */
export function installState(settings, wanted) {
  if (!withHooks(settings, wanted).changed) return "installed";
  return Object.values(settings.hooks ?? {}).some((groups) => Array.isArray(groups) && groups.some((g) => handlersOf(g).some(isOurs))) ? "outdated" : "absent";
}
