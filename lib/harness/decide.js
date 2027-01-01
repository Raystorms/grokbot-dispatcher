import { GUARDS } from "./guards/index.js";
import { applies } from "./match.js";
import { matchInput } from "./guard-context.js";

/**
 * What the harness makes of one event: which guards stop it and which rules apply. Decides only;
 * lib/harness/hook.js asks for allowances, records and answers the CLI.
 */

/** Runs `fn`; an error is handed to `onError` and counts as nothing found: one broken guard never stops the others, or the work. */
function safely(fn, onError, what) {
  try {
    return fn();
  } catch (e) {
    onError(e, what);
    return null;
  }
}

/**
 * The guards that stop the action, each `{ id, scope, allow, reason, instead }`: the fleet's (lib/harness/guards/), then
 * the `guards` of the fleet's files and of the repositories the action is in.
 * @param {object} view lib/harness/guard-context.js `guardView`
 * @param {{ fleet: object[], places: object[], deps?: object, onError: (e: Error, what: string) => void }} ctx
 */
export function stoppedBy(event, view, { fleet, places, deps, onError }) {
  const off = new Set(fleet.flatMap((f) => f.off));
  const out = [];
  for (const guard of GUARDS) {
    if (off.has(guard.id)) continue;
    const found = safely(() => guard.check(view), onError, guard.id);
    if (found) out.push({ id: guard.id, scope: "fleet", allow: guard.allow, ...found });
  }
  for (const { entry, scope } of matching("guards", event, { fleet, places, deps, off, onError })) {
    out.push({ id: entry.id, scope, allow: entry.allow ?? "self", reason: entry.reason, instead: entry.instead });
  }
  return out;
}

/** The rules that apply to the event, each `{ entry, scope, key, name }`: `key` is that repository's own, `name` the short form. */
export const rulesFor = (event, ctx) => matching("rules", event, { ...ctx, off: new Set(ctx.fleet.flatMap((f) => f.off)) });

/** The entries of `kind` that apply: the fleet's files' (at the first place, or none), then each repository's own. */
function matching(kind, event, { fleet, places, deps, off, onError }) {
  const at = places.length ? places : [null];
  const out = new Map();
  const take = (entry, scope, place) => {
    const name = `${scope}/${entry.id}`;
    // Two repositories may use one id, and both have their say.
    const key = scope === "repo" ? `${name}@${place.checkout.commonDir}` : name;
    if (out.has(key) || (scope === "fleet" && off.has(entry.id))) return;
    const hit = safely(() => {
      const { what, where } = input(place);
      return applies(entry, what, where);
    }, onError, name);
    if (hit) out.set(key, { entry, scope, key, name });
  };
  const inputs = new Map();
  const input = (place) => {
    if (!inputs.has(place)) inputs.set(place, matchInput(event, place, deps));
    return inputs.get(place);
  };
  for (const place of at) {
    for (const file of fleet) for (const entry of file[kind]) take(entry, "fleet", place);
    if (place?.file) for (const entry of place.file[kind]) take(entry, "repo", place);
  }
  return [...out.values()];
}
