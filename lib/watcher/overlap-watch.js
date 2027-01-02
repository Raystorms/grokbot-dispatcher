/**
 * Tells a bot when two of its active threads or workers edit the same lines of one repository (lib/repo/overlap.js), so it
 * can settle who does before one has to merge the other's; and when a worker ended with work that conflicts with what landed. It looks every few minutes, one look at a time, and sends one
 * `overlap` wake for all a bot wasn't told of yet: once per pair and file (lib/state/overlap-store.js).
 */
import { answerField } from "../notify-send.js";
import { redactedError, redactStrict } from "../redact.js";
import { activeLanes, findOverlaps, landedConflicts } from "../repo/overlap.js";
import { findBotConfig } from "../state/notify-config.js";
import { noteOverlaps, untoldOverlaps } from "../state/overlap-store.js";
import { oneLine } from "../text.js";
import { toWake } from "../wake/format.js";
import { OVERLAP_STATUS, wakeReason } from "../wake/statuses.js";
import { singleFlight } from "./single-flight.js";

const LOOK_MS = 3 * 60_000;
const TITLE_MAX = 120;

/** An overlap's files as keys: the bot, the two checkouts on their branches (either way round) and the file. */
const keysOf = (bot, { between, files }) => {
  const pair = between.map((l) => `${l.path ?? "landed"}@${l.branch}`).sort();
  return files.map(({ file }) => JSON.stringify([bot, ...pair, file]));
};

/** `overlaps` by the bot they concern: each bot a lane works for, so two bots' threads tell both. */
export function byBot(overlaps) {
  const out = new Map();
  for (const o of overlaps) for (const bot of new Set(o.between.map((l) => l.bot).filter(Boolean))) out.set(bot, [...(out.get(bot) ?? []), o]);
  return out;
}

const forWake = (o) => ({ ...o, between: o.between.map((l) => (l.title ? { ...l, title: oneLine(redactStrict(l.title), TITLE_MAX) } : l)) });

/**
 * @param {{ log: Function, canSend: () => boolean, readConfig: () => object, deliver: Function }} opts
 * @param {object} [deps] `lanes`, `find`, `now` and the store's file (tests)
 */
export function createOverlapWatch({ log, canSend, readConfig, deliver }, deps = {}) {
  const now = deps.now ?? Date.now;
  let problemsSaid = "";

  async function tell(bot, overlaps) {
    const entry = findBotConfig(readConfig(), bot);
    if (!entry) return;
    const fresh = new Set(untoldOverlaps(overlaps.flatMap((o) => keysOf(bot, o)), deps));
    const news = overlaps
      .map((o) => ({ ...o, files: o.files.filter((_, i) => fresh.has(keysOf(bot, o)[i])) }))
      .filter((o) => o.files.length);
    if (!news.length || !canSend()) return;
    const payload = { bot, threadId: null, title: null, projectId: null, status: OVERLAP_STATUS, reason: wakeReason(OVERLAP_STATUS), at: new Date(now()).toISOString(), overlaps: news.map(forWake) };
    const res = await deliver(entry, toWake(payload));
    log(res?.ok ? "overlap-wake-sent" : "overlap-wake-failed", { bot, pairs: news.length, files: fresh.size, ...(res?.ok ? {} : { error: res?.error ?? "delivery failed", ...answerField(res) }) });
    // One the connector won't take however often it is sent counts as told.
    if (res?.ok || res?.permanent) noteOverlaps([...fresh], now(), deps);
  }

  async function look() {
    try {
      const lanes = (deps.lanes ?? activeLanes)(deps);
      const landed = landedConflicts(deps);
      const { overlaps, problems } = lanes.length < 2 ? { overlaps: [], problems: [] } : await (deps.find ?? findOverlaps)(lanes, {}, deps);
      const said = problems.join("\n");
      if (said && said !== problemsSaid) log("overlap-look-incomplete", { error: said.slice(0, 1000) });
      problemsSaid = said;
      for (const [bot, its] of byBot([...overlaps, ...landed])) await tell(bot, its);
    } catch (e) {
      log("overlap-look-failed", { error: redactedError(e) });
    }
  }

  const flight = singleFlight(look);
  return { look: flight.run, busy: flight.busy, start: () => setInterval(flight.run, LOOK_MS) };
}
