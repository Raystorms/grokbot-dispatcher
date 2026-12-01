import {
  APPROVAL_STATUS,
  AUTH_STATUS,
  HELD_LAUNCH_STATUS,
  IDLE_UNSETTLED_STATUS,
  JOB_RUNNING_STATUS,
  LIMIT_STATUS,
  MERGE_STATUS,
  PAUSED_STATUS,
  QUESTION_STATUS,
  STALLED_STATUS,
} from "./statuses.js";
import { kindOf } from "./kinds/index.js";
import { MAX_THREADS } from "../thread-batch.js";
import { omittedMessagePaths, pathLabel } from "./message.js";

/**
 * What a wake tells the bot to do, read off the payload alone (pure): every wake carries
 *
 * - `readNeeded` (boolean): false when the payload already holds everything the bot needs (the run's final message
 *   whole, nothing cut or unreadable, nothing waiting whose text is left out, every earlier turn folded in either
 *   quiet or carried with its last message whole: `foldedEnds[].lastMessage`),
 *   so it can act without a `read`; true otherwise, with `readReason` (one of READ_REASONS) saying why. A turn's
 *   earlier progress messages don't count: its last message is its result.
 * - `next` (string, `<state>: <what to do>`): a short hint derived from the wake's state, never the agent's text
 *   (see nextHint).
 * - `readNote` (string, the payload's first field): the same in a plain sentence for whoever the wake's report is
 *   handed on to (a bot's main chat, say): that the message is whole and no read is needed, or which messages were
 *   left out (too big to send whole) and the `read` command that gets them (see readNote).
 *
 * Added as the wake is handed to the connector (lib/wake/format.js toWake), so every wake has them, re-sends included.
 */

/** Why a wake needs a `read`. */
export const READ_REASONS = Object.freeze({
  /** The result block couldn't be built or read (`partial`, or none at all). */
  noResult: "result-unavailable",
  /** The run's last message was cut (`result.lastMessage.truncated`): only a wake built before messages were never cut. */
  truncated: "message-truncated",
  /** The run's last message was left out, too big to send whole (`result.lastMessageOmitted`, lib/wake/message.js). */
  omitted: "message-omitted",
  /** The run ended without a message of its own. */
  noMessage: "no-final-message",
  /** A turn whose message the bot never got ended before this one (`foldedEnds`), and the wake doesn't carry it whole. */
  folded: "earlier-turns-folded",
  /** The plan the thread proposes isn't in the payload (`result.plan`), or was cut. */
  plan: "plan-not-included",
  /** The question couldn't be read, or was cut. */
  question: "question-incomplete",
  /** The approval's detail couldn't be read, or was cut. */
  approval: "approval-incomplete",
  /** The thread sits waiting on work, and its last message isn't in this wake whole. */
  stalled: "pending-work",
  /** A day-old thread whose last message isn't in this wake whole. */
  idle: "thread-idle",
  /** A wake group member carried in this wake has no usable result (none, partial, cut, or no final message). */
  group: "group-member-incomplete",
  /** A wake of another thread this wake carries (`pooled`) needs a read of its own (that entry's `readReason`). */
  pooled: "pooled-end-incomplete",
  /** A connector with a size limit (openbot) left something out of this wake: `omitted` names it (lib/notifiers/openbot.js). */
  trimmed: "payload-trimmed",
});

const ENDS = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

/** A folded end with nothing of its own to read: a run that never started, a compaction, a limit or pause notice. */
export const quietFold = (e) => Boolean(e?.unstarted || e?.compaction || e?.nudged) || e?.status === LIMIT_STATUS || e?.status === PAUSED_STATUS;

/**
 * A folded end the bot has whole in the wake: nothing of its own to read, or a completed run's last message carried
 * uncut. A failed or stopped run's last message is often a progress note that says nothing of why it ended: unread.
 */
export const toldFold = (e) => quietFold(e) || (e?.status === "completed" && wholeBlock(e.lastMessage));

const wholeBlock = (m) => Boolean(m && typeof m.text === "string" && !m.truncated);

/**
 * The folded ends in `list` the bot doesn't have whole (toldFold), but for a completed end whose run's message the
 * wake carries elsewhere: on another entry of that run (a run's message goes on one entry only, lib/watcher/core/
 * wake-blocks.js), or as `result` (`ownResult`, same run: the wake's own run's message is never carried twice).
 */
function unreadFolds(list, ownResult) {
  const ends = Array.isArray(list) ? list : [];
  const carried = new Set(ends.filter((e) => wholeBlock(e?.lastMessage)).map((e) => e.runId));
  // Left out of the wake, it is the wake's own read (`message-omitted`), not an earlier turn's.
  if ((wholeMessage(ownResult) || ownResult?.lastMessageOmitted) && ownResult.runId) carried.add(ownResult.runId);
  return ends.filter((e) => !toldFold(e) && !(e?.status === "completed" && e.runId && carried.has(e.runId)));
}

/** Why the payload isn't enough on its own, or null when it is. */
export function readReason(payload) {
  const p = payload ?? {};
  const status = p.status;
  if (status === AUTH_STATUS || status === MERGE_STATUS || status === HELD_LAUNCH_STATUS) return null;
  // A pooled end the bot already `read` (lib/watcher/core/reads.js): it has the turn, and the entry carries none of it.
  if (p.alreadyRead === true) return null;
  // Whatever the wake is about, a turn folded into it whose message the bot never got is unread.
  if (unreadFolds(p.foldedEnds, p.result).length) return READ_REASONS.folded;
  // Every held member a wake group's wake carries is the bot's to act on: one it can't act on from here is unread.
  if ((p.group?.members ?? []).some((m) => m?.state === "carried" && memberUnread(m))) return READ_REASONS.group;
  // The same for each pooled wake (lib/watcher/core/groups.js), whatever it is about: every one is the bot's to act on.
  if ((p.pooled ?? []).some((m) => m && readReason(m) !== null)) return READ_REASONS.pooled;
  // Its own end is what the bot's stop caused: nothing in it to read. A settle doesn't end a run, so a run settled
  // mid-way that then failed still has its error to read and report.
  if (p.stoppedOnPurpose?.by === "stop") return null;
  if (status === QUESTION_STATUS) return !p.question || p.question.partial || p.question.truncated ? READ_REASONS.question : null;
  if (status === APPROVAL_STATUS) {
    const blocks = Array.isArray(p.approvals) && p.approvals.length ? p.approvals : [p.approval];
    return p.approvalsTruncated || blocks.some((a) => !a?.detail || a.partial || a.truncated) ? READ_REASONS.approval : null;
  }
  // A day-old thread's last message whole is enough to settle it or follow up.
  if (status === IDLE_UNSETTLED_STATUS) return !wholeMessage(p.result) ? READ_REASONS.idle : null;
  // What it waits on is `pendingTasks`; with its last message whole, the bot can nudge or wait without a read.
  if (status === STALLED_STATUS) return wholeMessage(p.result) ? null : READ_REASONS.stalled;
  // A run that never started did nothing: there is nothing to read.
  if (p.unstarted) return null;
  if (p.awaiting === "plan-ready" && !(p.result?.plan?.text && !p.result.plan.truncated)) return READ_REASONS.plan;
  const r = p.result;
  if (!r || r.partial) return READ_REASONS.noResult;
  if (r.lastMessageOmitted) return READ_REASONS.omitted;
  if (r.lastMessage?.truncated) return READ_REASONS.truncated;
  if (!r.lastMessage && !r.compaction) {
    // A failed run says why in its error; a limit stop or a pause says what happened in its own fields.
    if (status === LIMIT_STATUS || status === PAUSED_STATUS || status === JOB_RUNNING_STATUS || (status === "failed" && r.error)) return null;
    if (ENDS.has(status)) return READ_REASONS.noMessage;
  }
  return null;
}

/** A result block with the turn's last message, whole. */
const wholeMessage = (r) => Boolean(r && !r.partial && r.lastMessage && !r.lastMessage.truncated);

/** A carried wake group member (lib/watcher/core/groups.js) whose result isn't enough to act on. */
const memberUnread = (m) => !m.result || m.result.partial || Boolean(m.result.lastMessageOmitted) || m.result.lastMessage?.truncated || (!m.result.lastMessage && !m.result.compaction) || unreadFolds(m.foldedEnds, m.result).length > 0;

const characters = (n) => `${Number(n).toLocaleString("en-US")} character${Number(n) === 1 ? "" : "s"}`;

/** The thread a block at `path` of `payload` is about: a pooled wake's or group member's own, else the wake's. */
function threadAt(payload, path) {
  const of = (e) => (typeof e?.threadId === "string" && e.threadId ? e.threadId : null);
  if (path[0] === "pooled") return of(payload.pooled?.[path[1]]);
  if (path[0] === "group" && path[1] === "members") return of(payload.group?.members?.[path[2]]);
  return of(payload);
}

/** The `read` that gets `threads` (one command per MAX_THREADS of them, lib/thread-batch.js), as `bot`. */
function readCommand(threads, bot) {
  const commands = [];
  for (let i = 0; i < threads.length; i += MAX_THREADS) {
    commands.push(`grokbot-dispatcher read --bot ${bot} ${threads.slice(i, i + MAX_THREADS).map((t) => `--thread ${t}`).join(" ")}`);
  }
  return commands.join(", then ");
}

/**
 * The messages the wake left out (`lastMessageOmitted`), as a bot reads them, and the `read` that gets them all
 * (lib/cli/commands/read.js takes several threads; more than MAX_THREADS take one command per that many): a
 * plain read, what is new since the bot's last read, so every message it never saw is there and nothing it hasn't
 * seen is hidden or skipped. `bot`: the carrying wake's, for a pooled entry (which has none of its own). Null when
 * none was left out.
 */
export function leftOutMessages(payload, { bot: carrier } = {}) {
  const paths = omittedMessagePaths(payload);
  if (!paths.length) return null;
  const said = paths.map((path) => {
    const { chars } = path.reduce((o, k) => o?.[k], payload).lastMessageOmitted;
    const thread = threadAt(payload, path);
    const size = Number.isInteger(chars) ? `${characters(chars)}, ` : "";
    return `${pathLabel([...path, "lastMessage"])} (${size}thread ${thread ?? "unknown"})`;
  });
  const threads = [...new Set(paths.map((p) => threadAt(payload, p) ?? "<thread id>"))];
  const bot = [payload?.bot, carrier].find((b) => typeof b === "string" && b) ?? "<agent id>";
  return { text: said.join("; "), count: paths.length, threads, bot, command: readCommand(threads, bot) };
}

/**
 * The plain sentence a wake starts with (`readNote`), for the bot and for whoever it hands the report on to: the
 * wake is complete and no read is needed; or which messages were left out (too big to send whole: a message is never
 * sent cut), the threads they are in, and the one `read` command that gets them, everything else in the wake being
 * whole; or why a read is needed. It never says more than `readNeeded` does. `reason`: the payload's read reason
 * (readReason), null when none.
 */
export function readNote(payload, reason = readReason(payload), opts = {}) {
  const m = payload?.result?.lastMessage;
  const hasText = Boolean(m) && typeof m.text === "string";
  const left = leftOutMessages(payload, opts);
  const leftOut = left ? `left out (too big to send whole): ${left.text}` : null;
  const toRead = left ? `To read ${left.count === 1 ? "it" : "them"}, run: ${left.command}` : null;
  if (!reason) {
    if (left) return `No read is needed: this wake holds what is needed to act, though it ${leftOut}. ${toRead}`;
    // A stalled, job-running or idle wake carries the thread's last message, which may not be a turn's final one.
    const which = [STALLED_STATUS, JOB_RUNNING_STATUS, IDLE_UNSETTLED_STATUS].includes(payload?.status) ? "last" : "final";
    return hasText
      ? `Complete: result.lastMessage.text is the thread's whole ${which} message (${characters(m.chars ?? m.text.length)}), and this wake holds everything needed to act. No read is needed.`
      : "Complete: this wake holds everything needed to act. No read is needed.";
  }
  // A connector that left out more than messages (lib/notifiers/openbot.js): `omitted` names it.
  if (reason === READ_REASONS.trimmed || (Array.isArray(payload?.omitted) && payload.omitted.length)) {
    const also = left ? `; also ${leftOut}` : "";
    return `Cut to fit the connector's size limit: omitted names what was left out${also}. Read the thread for the rest${left ? `: ${left.command}` : ""}${reason === READ_REASONS.trimmed ? "" : ` (readReason: ${reason})`}.`;
  }
  // Another thread needs the read (a pooled wake, a carried group member): name it, not this one.
  const others = otherThreadsToRead(payload, reason);
  if (!left && others.length) return `Read ${others.length === 1 ? "this thread" : "these threads"} before acting: ${others.join(", ")} (readReason: ${reason}).`;
  if (left) {
    // What the wake would still need read were its left-out messages there: nothing, or a reason of its own, whose
    // threads the one command reads too.
    const rest = readReason(withOmittedAsRead(payload));
    if (!rest) return `${left.count === 1 ? "Message" : "Messages"} ${leftOut}. Everything else in this wake is whole. ${toRead}`;
    const own = threadAt(payload, []) ?? "<thread id>";
    const more = [READ_REASONS.pooled, READ_REASONS.group].includes(rest) ? otherThreadsToRead(withOmittedAsRead(payload), rest) : [own];
    const threads = [...new Set([...left.threads, ...more])];
    return `${left.count === 1 ? "Message" : "Messages"} ${leftOut}. Read before acting (readReason: ${rest}): run: ${readCommand(threads, left.bot)}`;
  }
  return `Read the thread before acting (readReason: ${reason}).`;
}

/** `payload` with each message it left out taken as read (an empty whole one): what else it needs read. */
function withOmittedAsRead(payload) {
  let out = payload;
  for (const path of omittedMessagePaths(payload)) {
    const set = (v, rest) => {
      if (!rest.length) {
        const { lastMessageOmitted: _o, ...block } = v;
        return { ...block, lastMessage: { text: "", truncated: false } };
      }
      const copy = Array.isArray(v) ? [...v] : { ...v };
      copy[rest[0]] = set(v[rest[0]], rest.slice(1));
      return copy;
    };
    out = set(out, path);
  }
  return out;
}

/** The threads a `pooled-end-incomplete` or `group-member-incomplete` wake needs read: the entries that need one. */
function otherThreadsToRead(payload, reason) {
  const entries =
    reason === READ_REASONS.pooled
      ? pooledOf(payload).filter((m) => readReason(m) !== null)
      : reason === READ_REASONS.group
        ? (payload?.group?.members ?? []).filter((m) => m?.state === "carried" && memberUnread(m))
        : [];
  return entries.map((m) => (typeof m.threadId === "string" && m.threadId ? m.threadId : "unknown"));
}

/** The `next` hint: the wake's state and what the bot (or the user) does about it. */
export function nextHint(payload) {
  const p = payload ?? {};
  // A wake group (lib/watcher/core/groups.js): sent past the hold cap, or the group's last end with everyone done.
  if (p.group && p.groupTimeout) return "group-timeout: act on what is done, the rest still works";
  if (p.alreadyRead === true) return "already-read: you read this thread after this end; nothing new in it";
  if (p.group?.complete && p.status === "completed") return Array.isArray(p.merges) && p.merges.length ? "group-done: act on every member's result and merge" : "group-done: act on every member's result";
  // The bot stopped or settled the thread while this run was going (lib/watcher/core/wake-blocks.js stoppedOnPurpose): the
  // run's failure, stop or stall is what it asked for, so nothing here suggests a retry.
  if (p.stoppedOnPurpose?.by === "settle") return "stopped-on-purpose: you settled this thread while the run was going; don't resend, report the outcome if it matters";
  if (p.stoppedOnPurpose) return "stopped-on-purpose: you stopped this thread while the run was going; don't resend";
  // Each status's own hint is its descriptor's (lib/wake/kinds/); a status with none is to inspect.
  return kindOf(p.status)?.hint(p) ?? `${String(p.status ?? "unknown")}: inspect`;
}

/** The pooled wakes a payload carries (`pooled`), or none. */
const pooledOf = (payload) => (Array.isArray(payload?.pooled) ? payload.pooled.filter((m) => m && typeof m === "object") : []);

/** The `next` of a wake that carries pooled wakes: said first and plainly, so no thread of it is left unreported. */
export const coversHint = (count) => `This wake covers ${count} threads: report each one (see threads)`;

/** `readNeeded`, `readReason` (only when a read is needed), `readNote` and `next` for a payload (`opts`: readNote's). */
export function wakeHints(payload, opts = {}) {
  const reason = readReason(payload);
  const pooled = pooledOf(payload).length;
  const own = nextHint(payload);
  const next = pooled ? `${coversHint(pooled + 1)}. This thread: ${own}` : own;
  return { readNeeded: reason !== null, ...(reason ? { readReason: reason } : {}), readNote: readNote(payload, reason, opts), next };
}

/**
 * The payload with its hints (computed afresh: a payload carried over from an earlier wake is re-read), and each
 * pooled wake with its own: whether that one needs a `read`, why, and what to do about it.
 *
 * A wake that carries pooled wakes also starts with `threads`: every thread it covers, its own first, then each
 * pooled one, as `{ threadId, title, status, next }` only (the full entries stay in `pooled`), so a handler that
 * reads only the top of the payload still sees each one. `readNote` comes first otherwise (after `threads` and
 * `next` with them), so even a receiver that cuts the end of a long body still shows it.
 */
export function withHints(payload, opts = {}) {
  if (!payload || typeof payload !== "object") return payload;
  const { readNeeded: _n, readReason: _r, readNote: _o, next: _x, threads: _t, ...rest } = payload;
  // A pooled wake has no `bot` of its own: its readNote's `read` names the carrying wake's.
  const carrier = { bot: typeof rest.bot === "string" && rest.bot ? rest.bot : opts.bot };
  if (Array.isArray(rest.pooled)) rest.pooled = rest.pooled.map((m) => (m && typeof m === "object" ? withHints(m, carrier) : m));
  const hints = wakeHints(rest, opts);
  const pooled = pooledOf(rest);
  if (!pooled.length) return { readNote: hints.readNote, ...rest, ...hints };
  const line = (p, next) => ({ threadId: p.threadId ?? null, title: p.title ?? null, status: p.status ?? null, next });
  const threads = [line(rest, nextHint(rest)), ...pooled.map((p) => line(p, p.next))];
  return { threads, next: hints.next, readNote: hints.readNote, ...rest, ...hints };
}

/** The thread ids a payload's `pooled` block carries (for the sent record: ids only, never the wakes). */
export const pooledThreadIds = (payload) => pooledOf(payload).map((p) => p.threadId ?? null);
