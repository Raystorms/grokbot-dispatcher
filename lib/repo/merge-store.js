import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { pendingMergesPath } from "../paths.js";
import { botKey, buildMergeWakePayload, CLI_MERGING_STALE_MS, iso, keyOf, leaseFresh, matchesThread, movedOut, nowMs, pidLive, sameBot } from "./merge-entry.js";

/**
 * The `pending-merges.json` store (data folder) of `merge-when-green` (lib/repo/merge-queue.js, whose top says how an
 * entry's `stage` moves): every locked change to the file is made here, each only while the entry is as its caller saw
 * it (`rev`, bumped on each change). Beside `merges` the file holds `delivered` (the succeeded merges each bot was told
 * of), `movedPins` (the pins of merges that ended `head-moved`) and `cliClaims` (`merge`'s hold on an unqueued PR).
 */

/** Delivery tries (one per pass) before an undelivered `merge-result` wake is dropped. */
export const MAX_WAKE_TRIES = 5;
/** How long delivered merge records are kept (prevents duplicate merge-result wakes across restarts / CLI merges). */
export const DELIVERED_KEEP_MS = 30 * 24 * 60 * 60_000;
/** Upper bound on PR keys kept in `delivered` (oldest dropped first). */
const DELIVERED_MAX = 500;
/** How long the pin of a merge that ended `head-moved` is kept, so a later call on the new head still needs --repin. */
export const MOVED_PIN_KEEP_MS = 30 * 24 * 60 * 60_000;

const file = (deps) => deps.pendingFile ?? pendingMergesPath();
const empty = () => ({ version: 1, sequence: 0, merges: {} });
/** A locked change of the file: `change(data)` returns what the caller gets back. */
const update = (deps, change) => updateJsonFile(file(deps), change, { empty });
const readFile = (deps) => readJsonSafe(file(deps), empty);
const isMap = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const merges = (data) => (isMap(data?.merges) ? data.merges : {});
const deliveredMap = (data) => (isMap(data?.delivered) ? data.delivered : {});
/** `movedPins`: key -> { headSha, at }, the pin of a merge dropped after its head moved (see queueMerge). */
const movedPins = (data) => (isMap(data?.movedPins) ? data.movedPins : {});
/** The file's `merges`, made a map in `data` when it isn't one. */
const entries = (data) => (data.merges = merges(data));
/** The next revision: one counter for the whole file, so a merge cancelled and queued again never reuses a `rev`. */
const nextRev = (data) => {
  data.sequence = Math.max(Number.isInteger(data.sequence) ? data.sequence : 0, ...Object.values(merges(data)).map((m) => (Number.isInteger(m?.rev) ? m.rev : 0))) + 1;
  return data.sequence;
};

/** Every queued merge, as stored (`{ key: entry }`). */
export const readPendingMerges = (deps = {}) => merges(readFile(deps));

/** Delivered / handled PR merges recorded in the queue file (`{ key: { botLower: record } }`). */
export const readDeliveredMerges = (deps = {}) => deliveredMap(readFile(deps));

/** Whether `bot` already received (or completed via CLI `merge`) a succeeded merge result for `key`. */
function isDelivered(data, key, bot) {
  const byBot = deliveredMap(data)[key];
  return Boolean(byBot && typeof byBot === "object" && byBot[botKey(bot)]?.outcome === "merged");
}

/** Lockless isDelivered. */
export const wasDelivered = (key, bot, deps) => isDelivered(readFile(deps), key, bot);

/** Record that `bot` received/handled a succeeded merge of `key`, pruning expired entries and bounding size. */
function recordDelivered(data, key, rec, deps) {
  const now = nowMs(deps);
  const next = {};
  for (const [k, byBot] of Object.entries(deliveredMap(data))) {
    if (!isMap(byBot)) continue;
    const kept = Object.fromEntries(Object.entries(byBot).filter(([, r]) => r && typeof r === "object" && now - Date.parse(r.at ?? "") < DELIVERED_KEEP_MS));
    if (Object.keys(kept).length) next[k] = kept;
  }
  next[key] = { ...(next[key] ?? {}), [botKey(rec.bot)]: rec };
  const keys = Object.keys(next);
  if (keys.length > DELIVERED_MAX) {
    const oldest = keys
      .map((k) => [k, Math.max(...Object.values(next[k]).map((r) => Date.parse(r.at ?? "") || 0))])
      .sort((a, b) => a[1] - b[1])
      .slice(0, keys.length - DELIVERED_MAX);
    for (const [k] of oldest) delete next[k];
  }
  if (Object.keys(next).length) data.delivered = next;
  else delete data.delivered;
}

/** Drop the entry `cur` at `key`, keeping its pin when it ended `head-moved` and pruning expired pins. */
function dropEntry(data, key, cur, deps) {
  delete data.merges[key];
  // The approval was for this pin: a call on the new head must still say --repin once the entry is gone.
  const kept = Object.fromEntries(Object.entries(movedPins(data)).filter(([, p]) => nowMs(deps) - Date.parse(p?.at) < MOVED_PIN_KEEP_MS));
  if (cur.outcome?.reason === "head-moved") kept[key] = { headSha: cur.headSha, at: iso(deps) };
  if (Object.keys(kept).length) data.movedPins = kept;
  else delete data.movedPins;
}

/** Drop the `cliClaims` reservations of `key` that `match` takes (`(claim, botKey)`), and the empty maps they leave. */
function dropCliClaims(data, key, match) {
  const slot = data.cliClaims?.[key];
  if (!slot || typeof slot !== "object") return false;
  const gone = Object.entries(slot).filter(([bk, c]) => match(c, bk));
  for (const [bk] of gone) delete slot[bk];
  if (!Object.keys(slot).length) delete data.cliClaims[key];
  if (!Object.keys(data.cliClaims).length) delete data.cliClaims;
  return gone.length > 0;
}

/** `patch` applied to `entry`: a field set to undefined is removed. */
function applyPatch(entry, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete entry[k];
    else entry[k] = v;
  }
}

/** Locked change of one entry, only when it is still at `rev` (else null: the CLI or another pass changed it). */
export function commit(key, rev, patch, deps) {
  return update(deps, (data) => {
    const cur = entries(data)[key];
    if (!cur || cur.rev !== rev) return null;
    applyPatch(cur, patch);
    cur.rev = nextRev(data);
    cur.updatedAt = iso(deps);
    return structuredClone(cur);
  });
}

/** The re-runs started are recorded whatever else changed meanwhile, as long as the merge still waits on that head. */
export function recordRerun(key, headSha, rerun, deps) {
  return update(deps, (data) => {
    const cur = entries(data)[key];
    // One re-run per kind: a failed jobs' re-run (--rerun-failed-once) may follow the automatic one of cancelled checks.
    if (!cur || cur.stage !== "waiting" || cur.headSha !== headSha) return false;
    if (cur.rerun && !(cur.rerun.reason === "cancelled" && rerun.reason !== "cancelled")) return false;
    Object.assign(cur, { rerun, rev: nextRev(data), updatedAt: iso(deps) });
    return true;
  });
}

/**
 * The base update GitHub took is recorded whatever else changed meanwhile (a second merge-when-green call), as long as
 * the merge still waits on that head: without it, the merge commit GitHub makes would read as someone else's push.
 */
export function recordBaseUpdate(key, headSha, baseUpdate, deps) {
  return update(deps, (data) => {
    const cur = entries(data)[key];
    if (!cur || cur.stage !== "waiting" || cur.headSha !== headSha || cur.baseUpdate) return false;
    Object.assign(cur, { baseUpdate, rev: nextRev(data), updatedAt: iso(deps) });
    return true;
  });
}

/** Remove the entry at `rev`; with `recordAs`, a succeeded merge is recorded in `delivered` (`via` it). */
export function remove(key, rev, deps, { recordAs } = {}) {
  return update(deps, (data) => {
    const cur = entries(data)[key];
    if (cur?.rev !== rev) return false;
    dropEntry(data, key, cur, deps);
    if (recordAs && cur.outcome?.outcome === "merged") {
      recordDelivered(data, key, { bot: cur.bot, headSha: cur.headSha, mergeCommit: cur.outcome?.mergeCommit ?? null, outcome: "merged", via: recordAs, at: iso(deps) }, deps);
    }
    return true;
  });
}

/** The commit a new call for `key` must match (or say --repin to replace): the waiting merge's pin, else a moved one's. */
function pinOf(data, key) {
  const cur = merges(data)[key];
  if (cur && (cur.stage === "waiting" || movedOut(cur))) return { headSha: cur.headSha, entry: cur };
  const moved = movedPins(data)[key];
  return moved?.headSha ? { headSha: moved.headSha, entry: null } : null;
}

/** Lockless pinOf: for the refusal made before the slower checks (the locked putQueued decides for good). */
export const readPin = (key, deps) => pinOf(readFile(deps), key);

/**
 * Queue `spec` at `key`, or update the waiting merge's options. What stopped it, if anything: `{ alreadyMerged }`,
 * `{ cliBusy }`, `{ refused: entry }` (another bot's), `{ busy: entry }` (past waiting) or `{ moved: pin }` (the head
 * moved and no `repin`); else `{ previous, repinned }`.
 */
export function putQueued(key, spec, { repin, at }, deps) {
  const { bot } = spec;
  return update(deps, (data) => {
    entries(data);
    if (isDelivered(data, key, bot)) return { alreadyMerged: true };
    const cliSlot = data.cliClaims?.[key];
    const cliClaim = cliSlot && typeof cliSlot === "object" ? cliSlot[bot.toLowerCase()] : null;
    if (cliClaim) {
      if (pidLive(cliClaim.pid, deps) && leaseFresh(cliClaim.at, CLI_MERGING_STALE_MS, deps)) return { cliBusy: true };
      dropCliClaims(data, key, (c, bk) => bk === bot.toLowerCase());
    }
    const cur = data.merges[key];
    if (cur && !sameBot(cur.bot, bot)) return { refused: cur };
    if (cur && cur.stage !== "waiting" && !movedOut(cur)) return { busy: structuredClone(cur) };
    // The user approved the pinned commit, not what was pushed since: a new head replaces it only with --repin, also
    // once the merge ended with its head-moved wake.
    const pin = pinOf(data, key);
    if (pin && pin.headSha !== spec.headSha && !repin) return { moved: pin };
    delete data.movedPins?.[key];
    if (data.movedPins && !Object.keys(data.movedPins).length) delete data.movedPins;
    const repinned = pin && pin.headSha !== spec.headSha ? { from: pin.headSha, to: spec.headSha } : null;
    // A re-run used up, or a base update asked for, on another head doesn't count for this one.
    const sameHead = cur?.headSha === spec.headSha;
    const rerun = { ...(sameHead && cur.rerun ? { rerun: cur.rerun } : {}), ...(sameHead && cur.baseUpdate ? { baseUpdate: cur.baseUpdate } : {}) };
    // When this head was pinned: the no-checks grace counts from it, so a new head's CI gets its time to show up.
    const pinnedAt = cur?.headSha === spec.headSha ? (cur.pinnedAt ?? cur.createdAt) : at;
    data.merges[key] = { ...spec, stage: "waiting", createdAt: cur?.createdAt ?? at, pinnedAt, updatedAt: at, rev: nextRev(data), ...rerun };
    return { previous: cur && cur.stage === "waiting" ? structuredClone(cur) : null, repinned };
  });
}

/**
 * Drop `bot`'s waiting merge of PR `pr` (`repo` given, or the one queued PR of that number): `{ none }`, `{ several }`,
 * `{ entry, otherBot }`, `{ entry, late }` (past waiting: left as it is) or `{ entry, cancelled }`.
 */
export function dropQueued({ bot, pr, repo }, deps) {
  return update(deps, (data) => {
    const keys = Object.keys(entries(data)).filter((k) => data.merges[k]?.pr === pr && (!repo || k === keyOf(repo, pr)));
    if (keys.length !== 1) return keys.length ? { several: true } : { none: true };
    const entry = data.merges[keys[0]];
    if (!sameBot(entry.bot, bot)) return { entry, otherBot: true };
    if (entry.stage !== "waiting") return { entry, late: true };
    delete data.merges[keys[0]];
    return { entry, cancelled: true };
  });
}

/** Claim `cur` for delivery (`stage: "delivering"`) in `data`, owned by `ownerId`, with the rest of the claim's fields. */
function claimForDelivery(data, cur, ownerId, fields, deps) {
  const at = iso(deps);
  // Persist a stable `doneAt` on pre-upgrade `done` entries so retries keep the same OpenBot delivery ID.
  Object.assign(cur, { stage: "delivering", doneAt: cur.doneAt ?? at, deliveringPid: deps.pid ?? process.pid, deliveringOwner: ownerId, deliveringAt: at, ...fields, rev: nextRev(data), updatedAt: at });
  return structuredClone(cur);
}

/**
 * Atomically claim a `done` entry right before POSTing its wake so two watchers (or a thread wake folding it and
 * merge-watch) can never deliver the same merge twice. Returns `{ entry, payload }`, `{ alreadyDelivered: true }`,
 * or null if another caller already claimed/changed it.
 */
export function claimDelivery(e, { ownerId = null, via = "merge-result", threadId = null, dedupesRetries = false } = {}, deps = {}) {
  const key = keyOf(e.repo, e.pr);
  return update(deps, (data) => {
    const cur = entries(data)[key];
    if (!cur || cur.rev !== e.rev || cur.stage !== "done") return null;
    if (cur.outcome?.outcome === "merged" && isDelivered(data, key, cur.bot)) {
      delete data.merges[key];
      return { alreadyDelivered: true };
    }
    const fields = { deliveringVia: via, ...(dedupesRetries ? { deliveringDedupes: true } : {}), ...(threadId ? { deliveringThread: threadId } : {}) };
    const entry = claimForDelivery(data, cur, ownerId, fields, deps);
    return { entry, payload: buildMergeWakePayload(entry, entry.doneAt) };
  });
}

/**
 * Atomically claim a succeeded (`outcome: "merged"`) `done` merge for `(threadId, bot)` so the watcher core can fold
 * its `merge` block into the thread's `completed` / `final` wake instead of sending two wakes. Never claims a failed
 * or non-merged outcome. Fast-paths with a lockless read when nothing matches.
 */
export function claimMergeForThread({ threadId, bot, prUrls = [] }, { ownerId = null } = {}, deps = {}) {
  const foldable = (e) => e?.stage === "done" && !e.standaloneOnly && e.outcome?.outcome === "merged" && matchesThread(e, threadId, bot, prUrls);
  if (!Object.values(readPendingMerges(deps)).some(foldable)) return null;
  return update(deps, (data) => {
    for (const [key, cur] of Object.entries(entries(data))) {
      if (!foldable(cur)) continue;
      if (isDelivered(data, key, cur.bot)) {
        delete data.merges[key];
        continue;
      }
      const entry = claimForDelivery(data, cur, ownerId, { deliveringVia: "folded-wake", deliveringThread: threadId }, deps);
      return { entry, merge: buildMergeWakePayload(entry, entry.doneAt).merge };
    }
    return null;
  });
}

/** Record when merge-watch stops waiting for a thread wake to fold this succeeded merge (set once per entry). */
export function markFoldWait(e, untilIso, deps = {}) {
  if (e.foldWaitUntil) return e;
  return commit(keyOf(e.repo, e.pr), e.rev, { foldWaitUntil: untilIso }, deps) ?? e;
}

/**
 * Record when merge-watch stops holding this succeeded merge for the rest of its wake group (set once per entry):
 * past it, the merge goes out without waiting for the group (lib/watcher/merge-watch.js).
 */
export function markGroupWait(e, untilIso, deps = {}) {
  if (e.groupWaitUntil) return e;
  return commit(keyOf(e.repo, e.pr), e.rev, { groupWaitUntil: untilIso }, deps) ?? e;
}

const WATCHER_OWNED_STAGES = new Set(["merging", "merged", "finishing", "delivering"]);

/**
 * `merge` CLI: hold off any waiting merge-when-green entry of `bot` — or reserve ownership in `cliClaims` when no
 * queue entry exists yet so a concurrent `merge-when-green` cannot slip in while `merge` is running. If the watcher
 * (or another live `merge` CLI) already owns landing or reporting this PR for `bot`, returns `{ claimed: false, busy: true, stage }`.
 */
export function claimCliMerge({ repo, pr, bot, headSha }, deps = {}) {
  const key = keyOf(repo, pr);
  const busy = (stage) => ({ claimed: false, busy: true, stage });
  return update(deps, (data) => {
    const cur = entries(data)[key];
    if (cur && sameBot(cur.bot, bot)) {
      if (WATCHER_OWNED_STAGES.has(cur.stage) || (cur.stage === "done" && cur.outcome?.outcome === "merged")) return busy(cur.stage);
      if (cur.stage === "cli-merging" && pidLive(cur.cliPid, deps) && leaseFresh(cur.cliAt, CLI_MERGING_STALE_MS, deps)) return busy(cur.stage);
      if (cur.stage === "waiting" || cur.stage === "cli-merging") {
        const at = iso(deps);
        Object.assign(cur, { stage: "cli-merging", cliPid: deps.pid ?? process.pid, cliAt: at, ...(headSha ? { cliHeadSha: headSha } : {}), rev: nextRev(data), updatedAt: at });
        return { claimed: true, rev: cur.rev, inQueue: true };
      }
    }
    const claims = data.cliClaims && typeof data.cliClaims === "object" ? data.cliClaims : {};
    const slot = claims[key] && typeof claims[key] === "object" ? claims[key] : {};
    const existing = slot[bot.toLowerCase()];
    if (existing && pidLive(existing.pid, deps) && leaseFresh(existing.at, CLI_MERGING_STALE_MS, deps)) return busy("cli-merging");
    const at = iso(deps);
    const rev = nextRev(data);
    slot[bot.toLowerCase()] = { bot, pid: deps.pid ?? process.pid, at, ...(headSha ? { headSha } : {}), rev };
    claims[key] = slot;
    data.cliClaims = claims;
    return { claimed: true, rev, inQueue: false };
  });
}

/** `merge` CLI: renew a live `cli-merging` claim (or standalone `cliClaims` reservation) during long post-merge work. */
export function touchCliMerge({ repo, pr, rev }, deps = {}) {
  const key = keyOf(repo, pr);
  return update(deps, (data) => {
    const at = iso(deps);
    let touched = false;
    const slot = data.cliClaims?.[key];
    for (const c of slot && typeof slot === "object" ? Object.values(slot) : []) {
      if (c?.rev !== rev) continue;
      c.at = at;
      touched = true;
    }
    const cur = entries(data)[key];
    if (cur && cur.stage === "cli-merging" && cur.rev === rev) {
      cur.cliAt = at;
      cur.updatedAt = at;
      touched = true;
    }
    return touched;
  });
}

/** `merge` CLI: release a `cli-merging` claim (or standalone `cliClaims` reservation) when `gh pr merge` did not confirm a merge. */
export function releaseCliMerge({ repo, pr, rev }, deps = {}) {
  const key = keyOf(repo, pr);
  return update(deps, (data) => {
    let released = dropCliClaims(data, key, (c) => c?.rev === rev);
    const cur = entries(data)[key];
    if (cur && cur.stage === "cli-merging" && cur.rev === rev) {
      applyPatch(cur, { stage: "waiting", cliPid: undefined, cliAt: undefined, cliHeadSha: undefined, rev: nextRev(data), updatedAt: iso(deps) });
      released = true;
    }
    return released;
  });
}

/**
 * `merge` CLI: PR `pr` in `repo` merged for `bot`. Drops any queued merge-when-green entry or CLI reservation of that
 * same bot (whatever stage it was in) and records the merge in `delivered` so the watcher never settles, syncs or wakes
 * a second time for it. Another bot's queued entry is left alone so that bot still gets its one wake.
 */
export function completeCliMerge({ repo, pr, bot, headSha = null, mergeCommit = null, mergedAt = null }, deps = {}) {
  const key = keyOf(repo, pr);
  return update(deps, (data) => {
    if (data.cliClaims?.[key]?.[bot.toLowerCase()]) dropCliClaims(data, key, (c, bk) => bk === bot.toLowerCase());
    const cur = entries(data)[key];
    const removed = Boolean(cur && sameBot(cur.bot, bot));
    if (removed) delete data.merges[key];
    recordDelivered(data, key, { bot, headSha, mergeCommit, mergedAt, outcome: "merged", via: "cli-merge", at: iso(deps) }, deps);
    return { removed };
  });
}

/** The wake went out (standalone or folded into a thread wake): remove the entry and record a succeeded merge. */
export const wakeDelivered = (e, deps = {}) => remove(keyOf(e.repo, e.pr), e.rev, deps, { recordAs: deps.via ?? "merge-result" });

/** The claim fields a `done` entry sheds when its delivery is to be tried again. */
const CLAIM_FIELDS = ["deliveringPid", "deliveringOwner", "deliveringAt", "deliveringVia", "deliveringThread", "finishingPid", "finishingOwner", "finishingAt", "cliPid", "cliAt"];

/**
 * The wake didn't go out: restore `stage: "done"` (clearing delivery claim fields) to try again next pass, until
 * MAX_WAKE_TRIES (or a permanent failure) drops it. `standaloneOnly: true` pins retries to standalone `merge-result`
 * (used when a deduping connector had an uncertain standalone response so a later fold cannot switch delivery IDs).
 * A wake group's merges whose one wake had an uncertain response on such a connector are retried together under the
 * same delivery id: the first carries `groupRetry` (`{ name, keys }`), each other one `heldBy` (the first's key).
 */
export function wakeFailed(e, { permanent = false, countTry = true, standaloneOnly = false, groupRetry = null, heldBy = null } = {}, deps = {}) {
  const key = keyOf(e.repo, e.pr);
  return update(deps, (data) => {
    const cur = entries(data)[key];
    if (!cur || cur.rev !== e.rev) return false;
    const tries = (cur.wakeTries ?? 0) + (countTry ? 1 : 0);
    if (permanent || tries >= MAX_WAKE_TRIES) {
      dropEntry(data, key, cur, deps);
      return true;
    }
    cur.stage = "done";
    for (const k of CLAIM_FIELDS) delete cur[k];
    const retry = { ...(standaloneOnly ? { standaloneOnly: true } : {}), ...(groupRetry ? { groupRetry } : {}), ...(heldBy ? { heldBy } : {}) };
    Object.assign(cur, retry, { wakeTries: tries, rev: nextRev(data), updatedAt: iso(deps) });
    return false;
  });
}
