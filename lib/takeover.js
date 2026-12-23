function ms(v) {
  const t = Date.parse(v ?? "");
  return Number.isFinite(t) ? t : NaN;
}

/** A question or approval was waiting when the message was sent, so the message answers it. */
function answersPendingRequest(runtimeRequests, atMs) {
  return (runtimeRequests ?? []).some((r) => {
    const created = ms(r.createdAt);
    if (!(created <= atMs)) return false;
    if (r.status === "pending") return true;
    const resolved = ms(r.resolvedAt);
    return Number.isFinite(resolved) && resolved >= atMs;
  });
}

/**
 * User-role messages: `projection.messages` is what T3 derives the shell's `latestUserMessageAt`
 * from, so a message the shell reports is there; visible turn items are the fallback.
 */
function userMessages(projection) {
  if (Array.isArray(projection?.messages)) {
    return projection.messages
      .filter((m) => m?.role === "user")
      .map((m) => ({ messageId: m.id, createdBy: m.createdBy, creationSource: m.creationSource, at: m.createdAt ?? m.updatedAt, updatedAt: m.updatedAt ?? m.createdAt, text: m.text }));
  }
  return (projection?.visibleTurnItems ?? [])
    .map((v) => v?.item)
    .filter((i) => i?.type === "user_message")
    .map((i) => ({ messageId: i.messageId ?? i.id, createdBy: i.createdBy, creationSource: i.creationSource, at: i.startedAt ?? i.updatedAt, updatedAt: i.updatedAt ?? i.startedAt, text: i.text }));
}

const userAuthored = (m) => (!m.createdBy || m.createdBy === "user") && m.creationSource !== "server";

function canBeRunInput(m, id) {
  return userAuthored(m)
    || (m.createdBy === "agent" && m.creationSource === "mcp")
    || (m.createdBy === "user" && m.creationSource === "server" && String(id ?? "").startsWith("async-answer:"));
}

/** Evidence that this run took a human, bot or dispatcher pause message. */
export function runTookMessage(projection, runId, shell, lastAssistant, { sent, legacyPauseText, legacyNudgeText }) {
  const run = projection?.runs?.find((r) => r.id === runId);
  const kindOf = (id) => sent?.messageKinds?.get(id);
  const hasSentText = (id, text, expected) => typeof text === "string" && text === expected && sent?.messages?.has(id);
  const isPause = (id, text) => kindOf(id) === "pause"
    || hasSentText(id, text, legacyPauseText);
  const isNudge = (id, text) => kindOf(id) === "nudge"
    || (Boolean(id) && id === run?.userMessageId && hasSentText(id, text, legacyNudgeText));
  if (isPause(run?.userMessageId)) return true;
  // A message steered into this run can have been created earlier, while it was still queued.
  const addressedToRun = (m) => {
    if (m?.type !== "user_message" || m.runId !== runId) return false;
    const id = m.messageId ?? m.id;
    if (!canBeRunInput(m, id) || isNudge(id, m.text)) return false;
    return isPause(id, m.text) || Boolean(run?.userMessageId && id && id !== run.userMessageId);
  };
  if (projection?.turnItems?.some(addressedToRun) || projection?.visibleTurnItems?.some((v) => addressedToRun(v?.item))) return true;
  const started = ms(run?.startedAt ?? shell.latestRunStartedAt);
  const ended = ms(run?.completedAt ?? shell.latestRunCompletedAt);
  const replied = ms(lastAssistant?.completedAt ?? lastAssistant?.updatedAt ?? lastAssistant?.startedAt);
  // The shell can see messages outside the bounded projection, including bot messages signed as agents.
  // Its broader timestamp also moves for T3 automation, which we exclude when the projection identifies it.
  let authoredAt = ms(shell.latestUserAuthoredMessageAt);
  let anyAt = ms(shell.latestUserMessageAt);
  if (isNudge(run?.userMessageId) && authoredAt <= started) authoredAt = NaN;
  let latest = -Infinity;
  for (const m of userMessages(projection)) {
    if (isNudge(m.messageId, m.text) || !canBeRunInput(m, m.messageId)) {
      const updated = ms(m.updatedAt);
      if (updated === authoredAt) authoredAt = NaN;
      if (updated === anyAt) anyAt = NaN;
      continue;
    }
    if (m.messageId === run?.userMessageId && isPause(m.messageId, m.text)) return true;
    const at = ms(m.at);
    if (at > started && at <= ended) return true;
    if (at > latest) latest = at;
  }
  if ((authoredAt > started && authoredAt <= ended) || (anyAt > started && anyAt <= ended)) return true;
  if (authoredAt > latest) latest = authoredAt;
  return Number.isFinite(latest) && replied > latest;
}

/**
 * Sort the user messages newer than `sinceIso`: sent by a bot through grokbot-dispatcher, an answer to a
 * pending question/approval (T3 cancels the request and steers the message into the run), or
 * the user stepping in. Messages T3 itself or an agent wrote (`createdBy` other than "user", or
 * `creationSource: "server"`, such as T3's own "Continue where you left off." after a usage limit
 * resets) are never stepping in.
 * @param {object} projection thread projection
 * @param {string | null} sinceIso
 * @param {{ messages: Map<string, string> }} sent every bot's sent log for the thread
 * @param {string} [claimedAt] when a bot claimed the thread: a message written by then is never stepping in, even when
 *   T3 touches it later (a queued one that starts)
 * @returns {{ steppedIn: { messageId: string, at: string, text?: string } | null, bot: number, answers: number,
 *   other: number, seenUpTo: string | null }} `seenUpTo`: newest user message in the projection; `steppedIn.text`:
 *   what the user typed, as the projection has it (when it has it)
 */
export function classifyNewUserMessages(projection, sinceIso, sent, claimedAt) {
  const since = ms(sinceIso);
  const out = { steppedIn: null, bot: 0, answers: 0, other: 0, seenUpTo: null };
  const all = userMessages(projection);
  for (const m of all) if (!(ms(m.updatedAt) <= ms(out.seenUpTo))) out.seenUpTo = m.updatedAt ?? out.seenUpTo;
  const fresh = all
    .filter((m) => !Number.isFinite(since) || ms(m.updatedAt) > since)
    .sort((a, b) => ms(a.at) - ms(b.at));
  for (const m of fresh) {
    if (!userAuthored(m) || ms(m.at) <= ms(claimedAt)) {
      out.other++;
      continue;
    }
    if (m.messageId && sent?.messages?.has(m.messageId)) {
      out.bot++;
      continue;
    }
    if (answersPendingRequest(projection?.runtimeRequests, ms(m.at))) {
      out.answers++;
      continue;
    }
    out.steppedIn ??= { messageId: m.messageId, at: m.at, ...(typeof m.text === "string" && m.text.trim() ? { text: m.text } : {}) };
  }
  return out;
}
