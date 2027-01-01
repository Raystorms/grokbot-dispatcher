import { applyBrief } from "./worker-brief.js";
import { checkoutAt, repositoryName } from "./checkout.js";
import { rulesFor, stoppedBy } from "./decide.js";
import { cliCommand, guardView, placesOf, runGit } from "./guard-context.js";
import { readEvent } from "./input.js";
import { rerouteLaunch } from "./launches.js";
import { logHarness } from "./log.js";
import { answer, heldText, notesText, stoppedText } from "./messages.js";
import { fleetFiles } from "./rules-file.js";
import { findGrant, useGrant } from "../state/harness-grants.js";
import { readHarnessSession, sweepHarnessSessions, writeHarnessSession } from "../state/harness-sessions.js";
import { markWorkerCheckout } from "../state/worker-checkouts.js";
import { pathsEqual } from "../fs-paths.js";

/**
 * One run of the harness hook: the CLI's event in, its answer out (`null`: nothing to say, the action goes on). A
 * session's start and its prompts get the rules that apply to them; a tool call is stopped by a guard, held once by a
 * `before` rule, or let on with the rules that apply to it. Each rule is given once a session, and again after a
 * compaction, as the thread has lost it by then. Every error is logged and lets the action on.
 */

/** A session that starts its context anew: what it was shown before is gone. */
const FRESH = new Set(["startup", "clear", "compact"]);

/**
 * @param {"claude" | "codex"} provider
 * @param {object} input the hook's parsed stdin
 * @param {{ fleet?: object[], platform?: string, git?: Function, env?: object, now?: number, prepare?: Function }} [deps] (tests)
 * @returns {Promise<object | null>} the JSON the CLI reads
 */
export async function runHook(provider, input, deps = {}) {
  const event = readEvent(provider, input, deps);
  if (!event) return null;
  if (event.event === "stop") return endTurn(event);
  const session = readHarnessSession(event);
  const before = JSON.stringify(session);
  const ctx = { fleet: deps.fleet ?? fleetFiles(), places: placesOf(event), deps, onError };
  const out = event.event === "tool" ? await onTool(event, session, ctx) : onText(event, session, ctx);
  if (JSON.stringify(session) !== before) writeHarnessSession(event, session);
  return out;
}

const onError = (e, what) => logHarness("error", { what, error: e?.message ?? String(e) });

/** The record of a checkout this session or its subagent works in (the folder it is in). */
const inOwn = (event) => {
  const root = checkoutAt(event.cwd)?.root;
  return (c) => Boolean(root) && c.sessionId === event.sessionId && pathsEqual(c.path, root);
};

/**
 * The checkout a delegated task or a subagent has is free once it is done; a follow-up takes it again (onText). A
 * session someone opened in one (`claude --worktree`) keeps it between its turns.
 */
function endTurn(event) {
  const { ticket } = readHarnessSession(event);
  const mine = event.hookEvent === "SubagentStop" ? inOwn(event) : () => false;
  markWorkerCheckout((c) => Boolean(ticket && c.ticket === ticket) || mine(c), { done: true });
  return null;
}

/** A session's start or a prompt: the rules that apply, and for a prompt what it says about merging and about a checkout of its own. */
function onText(event, session, ctx) {
  const notes = [];
  if (event.event === "start") {
    if (FRESH.has(event.source)) session.shown = {};
    sweepHarnessSessions();
    for (const { checkout, file } of ctx.places) if (file?.problems.length) notes.push(`${file.file} has mistakes, so part of it is ignored (\`${cliCommand(["harness", "check", "--repo-path", checkout.root])}\` lists them): ${file.problems[0]}`);
  } else {
    notes.push(...applyBrief(event, session));
    markWorkerCheckout(inOwn(event), { done: false });
  }
  const rules = unshown(rulesFor(event, ctx), session);
  const text = notesText(rules, { notes, repo: nameOf(ctx.places) });
  return text ? answer.context(event, text) : null;
}

const nameOf = (places) => (places[0] ? repositoryName(places[0].checkout) : null);

/** The rules not given to this session yet, marked as given. */
function unshown(rules, session) {
  const fresh = rules.filter(({ key }) => !session.shown?.[key]);
  for (const { key } of fresh) session.shown = { ...session.shown, [key]: 1 };
  return fresh;
}

async function onTool(event, session, ctx) {
  if (!event.action) return null;
  const stops = stoppedBy(event, guardView(event, { session, places: ctx.places, ...ctx.deps }), ctx);
  const refused = refusedOf(stops, event, ctx);
  if (refused.length) return answer.deny(event, stoppedText(refused, event));

  const rules = rulesFor(event, ctx);
  const holding = rules.filter(({ entry, key }) => entry.before && !session.held?.[key] && !session.shown?.[key]);
  if (holding.length) {
    for (const { key } of holding) session.held = { ...session.held, [key]: 1 };
    unshown(holding, session);
    logHarness("held", { rules: holding.map((r) => r.key).join(" "), session: event.sessionId, repo: nameOf(ctx.places) });
    return answer.deny(event, heldText(holding));
  }
  const text = notesText(unshown(rules, session), { repo: nameOf(ctx.places), action: true });
  if (event.action.kind === "t3") return launch(event, ctx, text);
  return text ? answer.context(event, text) : null;
}

/** A launch that asks for a fresh worktree, sent through the reuse instead; one that can't be is left as it is. */
async function launch(event, { deps }, text) {
  try {
    const prepare = deps.prepare ?? (async (opts) => (await import("../worktree/worker.js")).prepareWorkerCheckout(opts));
    const found = await rerouteLaunch(event, { git: deps.git ?? runGit, env: deps.env ?? process.env, prepare });
    if (found) return answer.rewrite(event, found.input, [text, found.note].filter(Boolean).join("\n"));
  } catch (e) {
    onError(e, `launch ${event.action.tool}`);
  }
  return text ? answer.context(event, text) : null;
}

/** The stops that have no allowance. Allowances are used up only when they cover every stop, so none is wasted on a call that is refused anyway. */
function refusedOf(stops, event, { places, deps }) {
  if (!stops.length) return [];
  const grants = stops.map((stop) => ({ stop, who: { session: event.sessionId, guard: stop.id }, grant: findGrant({ session: event.sessionId, guard: stop.id }, deps.now) }));
  let refused = grants.filter(({ grant }) => !grant);
  if (!refused.length) refused = grants.filter(({ who, grant }) => !useGrant(who, grant));
  const note = { session: event.sessionId, repo: nameOf(places) };
  if (!refused.length) for (const { stop, grant } of grants) logHarness("allowed", { guard: stop.id, reason: grant.reason, ...note });
  else for (const { stop } of refused) logHarness("blocked", { guard: stop.id, scope: stop.scope, ...note });
  return refused.map(({ stop }) => stop);
}
