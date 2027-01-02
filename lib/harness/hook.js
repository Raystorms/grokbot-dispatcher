import { applyBrief, continueWorker } from "./worker-brief.js";
import { checkoutAt, repositoryName } from "./checkout.js";
import { rulesFor, stoppedBy } from "./decide.js";
import { cliCommand, guardView, placesOf, runGit } from "./guard-context.js";
import { readEvent } from "./input.js";
import { rerouteLaunch } from "./launches.js";
import { logHarness } from "./log.js";
import { answer, fitting, heldText, notesText, stoppedText } from "./messages.js";
import { fleetFiles } from "./rules-file.js";
import { findGrant, useGrant } from "../state/harness-grants.js";
import { readHarnessSession, sweepHarnessSessions, writeHarnessSession } from "../state/harness-sessions.js";
import { listWorkerCheckouts, markWorkerCheckout, touchWorkerCheckouts } from "../state/worker-checkouts.js";
import { resolveMessage } from "../wake/landing.js";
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
 * @param {{ fleet?: object[], platform?: string, git?: Function, env?: object, now?: number, prepare?: Function, ready?: Function, checkLanding?: Function }} [deps] (tests)
 * @returns {Promise<object | null>} the JSON the CLI reads
 */
export async function runHook(provider, input, deps = {}) {
  const event = readEvent(provider, input, deps);
  if (!event) return null;
  if (event.event === "stop") return endTurn(event, deps);
  const session = readHarnessSession(event);
  const before = JSON.stringify(session);
  const ctx = { fleet: deps.fleet ?? fleetFiles(), places: placesOf(event), deps, onError };
  const out = event.event === "tool" ? await onTool(event, session, ctx) : onText(event, session, ctx);
  const injected = out?.hookSpecificOutput?.additionalContext;
  if (injected) session.contextBytes = (session.contextBytes ?? 0) + Buffer.byteLength(injected);
  if (JSON.stringify(session) !== before) writeHarnessSession(event, session);
  return out;
}

const onError = (e, what) => logHarness("error", { what, error: e?.message ?? String(e) });

/** The records of the checkouts this session asked for itself, a second one it works in by path among them. */
const ofSession = (event) => (c) => !c.agentId && c.sessionId === event.sessionId;

/** The record of the checkout this session itself is open in. */
const inOwn = (event) => {
  const root = checkoutAt(event.cwd)?.root;
  return (c) => Boolean(root) && ofSession(event)(c) && pathsEqual(c.path, root);
};

/** The hook has 10 seconds in all; a check that takes longer is left out. */
const LANDING_TIMEOUT_MS = 7_000;

/** How the work in a worker's checkout stands against the branch its parent is on; null when that can't be told. */
async function landingOf(record, deps) {
  try {
    const check = deps.checkLanding ?? (await import("../repo/landing-check.js")).checkLanding;
    return await check(record.path, { into: record.into, timeoutMs: LANDING_TIMEOUT_MS });
  } catch (e) {
    onError(e, `landing check ${record.path}`);
    return null;
  }
}

/**
 * The checkout a delegated task has is free once its turn ends with nothing left running, and the one made for a
 * subagent once that subagent is done (not when another one that only looked around in it is). A follow-up takes it again
 * (onText). A session someone opened in one (`claude --worktree`) keeps it between its turns. Work that conflicts with what
 * landed meanwhile is sent back once, while the worker still knows it: then it isn't done yet.
 */
async function endTurn(event, deps) {
  let own = (c) => Boolean(c.agentId) && c.agentId === event.agentId && c.sessionId === event.sessionId;
  if (event.hookEvent !== "SubagentStop") {
    touchWorkerCheckouts(ofSession(event));
    const { ticket } = readHarnessSession(event);
    if (!ticket || event.background) return null;
    own = (c) => c.ticket === ticket;
  }
  const record = listWorkerCheckouts().findLast(own);
  if (!record) return null;
  const landing = await landingOf(record, deps);
  const told = Boolean(landing?.conflicts.length) && !record.conflictToldAt;
  markWorkerCheckout(own, { done: !told, landing, told });
  return told ? answer.goOn(resolveMessage(landing)) : null;
}

/** A session's start or a prompt: the rules that apply, and for a prompt what it says about merging and about a checkout of its own. */
function onText(event, session, ctx) {
  const notes = [];
  session.from ??= event.cwd;
  if (event.event === "start") {
    if (FRESH.has(event.source)) Object.assign(session, { shown: {}, waiting: undefined });
    sweepHarnessSessions();
    for (const { checkout, file } of ctx.places) if (file?.problems.length) notes.push(`${file.file} has mistakes, so part of it is ignored (\`${cliCommand(["harness", "check", "--repo-path", checkout.root])}\` lists them): ${file.problems[0]}`);
  } else {
    notes.push(...applyBrief(event, session));
    markWorkerCheckout(inOwn(event), { done: false });
    touchWorkerCheckouts(ofSession(event));
  }
  const text = notesText(tellNow(rulesFor(event, ctx), session, notes), { notes, repo: nameOf(ctx.places) });
  return text ? answer.context(event, text) : null;
}

const nameOf = (places) => (places[0] ? repositoryName(places[0].checkout) : null);

/** The rules not given to this session yet, marked as given. */
function unshown(rules, session) {
  const fresh = rules.filter(({ key }) => !session.shown?.[key]);
  for (const { key } of fresh) session.shown = { ...session.shown, [key]: 1 };
  return fresh;
}

/** The texts to give the thread now: those of the rules it doesn't have yet, as many as fit. The rest come with its next event. */
function tellNow(rules, session, notes) {
  const texts = [...(session.waiting ?? []), ...unshown(rules, session).map(({ entry }) => entry.text)];
  const now = fitting(texts, notes);
  session.waiting = texts.length > now.length ? texts.slice(now.length) : undefined;
  return now;
}

async function onTool(event, session, ctx) {
  if (!event.action) return null;
  continueWorker(event, session);
  const known = briefed(event, session);
  const stops = stoppedBy(event, guardView(event, { session: known, places: ctx.places, ...ctx.deps }), ctx);
  const grants = stops.map((stop) => grantFor(stop, event, ctx));
  const missing = grants.filter(({ grant }) => !grant);
  if (missing.length) return refuse(missing, event, ctx);

  const rules = rulesFor(event, ctx);
  const holding = rules.filter(({ entry, key }) => entry.before && !session.held?.[key] && !session.shown?.[key]);
  if (holding.length) {
    for (const { key } of holding) session.held = { ...session.held, [key]: 1 };
    unshown(holding, session);
    logHarness("held", { rules: holding.map((r) => r.name).join(" "), session: event.sessionId, repo: nameOf(ctx.places) });
    return answer.deny(event, heldText(holding));
  }
  // Only now, as the call goes ahead: an allowance is for a call that runs. One is for every guard of its name.
  const taken = grants.filter(({ stop, who, grant }, i) => grants.findIndex((g) => g.stop.id === stop.id) === i && !useGrant(who, grant));
  if (taken.length) return refuse(taken, event, ctx);
  for (const { stop, grant } of grants) logHarness("allowed", { guard: stop.id, reason: grant.reason, session: event.sessionId, repo: nameOf(ctx.places) });
  const text = notesText(tellNow(rules, session), { repo: nameOf(ctx.places), action: true });
  if (event.action.kind === "t3") return launch(event, ctx, text, known.from);
  return text ? answer.context(event, text) : null;
}

/** A launch that asks for a fresh worktree, sent through the reuse instead; one that can't be is left as it is. */
async function launch(event, { deps }, text, startedIn) {
  try {
    const prepare = deps.prepare ?? (async (opts) => (await import("../worktree/worker.js")).prepareWorkerCheckout(opts));
    const ready = deps.ready ?? (async (target) => (await import("./install/ready.js")).hooksReady(target));
    const found = await rerouteLaunch(event, { git: deps.git ?? runGit, env: deps.env ?? process.env, prepare, ready, startedIn });
    if (found) return answer.rewrite(event, found.input, [text, found.note].filter(Boolean).join("\n"));
  } catch (e) {
    onError(e, `launch ${event.action.tool}`);
  }
  return text ? answer.context(event, text) : null;
}

/** What the thread's brief said holds for its subagents too: their own record never sees a prompt. */
function briefed(event, session) {
  if (!event.agentId) return session;
  const { leadMerges, ticket, from } = readHarnessSession({ sessionId: event.sessionId });
  return { ...session, leadMerges, ticket, from };
}

/** A stop with the allowance its session has for it, if any. */
function grantFor(stop, event, { deps }) {
  const who = { session: event.sessionId, guard: stop.id };
  return { stop, who, grant: findGrant(who, deps.now) };
}

function refuse(grants, event, { places }) {
  for (const { stop } of grants) logHarness("blocked", { guard: stop.id, scope: stop.scope, session: event.sessionId, repo: nameOf(places) });
  const stops = grants.map(({ stop }) => stop);
  let text;
  try {
    text = stoppedText(stops, event);
  } catch (e) {
    // What stopped it still does, whatever is wrong with its words.
    onError(e, "a guard's text");
    text = `Stopped by the guard "${stops.map((s) => s.id).join('", "')}".`;
  }
  return answer.deny(event, text);
}
