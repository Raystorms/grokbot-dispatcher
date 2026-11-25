/**
 * The `openbot` connector's delivery id and signature (lib/notifiers/openbot.js): what makes two deliveries the same
 * wake (OpenBot deduplicates retries on the id), and the HMAC over the bytes sent.
 */
import { createHash, createHmac } from "node:crypto";

const isObject = (m) => Boolean(m) && typeof m === "object";
const scalar = (v) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : null);
/** Each entry's `keys` as plain values, in a fixed order whatever order they were carried in. */
const sortedLines = (list, keys) =>
  Array.isArray(list) ? list.filter(isObject).map((e) => JSON.stringify(keys.map((k) => scalar(e[k])))).sort() : [];

/**
 * What makes a wake the same wake: who, which thread, which state, when it was reached, how often it was re-sent (a
 * wake with no `at` of its own: its other plain fields too), and which other threads' ends it carries (each pooled
 * wake and group member by thread, state and run). A retry of the same wake rebuilds the rest (usage, result, folded
 * ends) and may differ in those; a re-send (`resend`), a final wake, each job-cap wake and a wake carrying a different
 * set of ends are separate deliveries, so an end newly pooled into a wake whose earlier delivery landed is never taken
 * for that delivery's duplicate. Other wakes (merge result, auth) add what tells one from the next.
 */
function wakeIdentity(payload) {
  const p = payload ?? {};
  const named = [p.bot, p.threadId, p.status, p.reason, p.at, p.resend, p.final, p.capWake, p.merge?.repo, p.merge?.pr, p.merge?.headSha, p.merge?.outcome, p.auth?.problem, p.auth?.expiresAt].map(scalar);
  const carried = [sortedLines(p.pooled, ["threadId", "status", "at", "runId"]), sortedLines(p.group?.members, ["threadId", "state", "status", "at", "runId"])];
  const identity = carried.some((c) => c.length) ? [...named, carried] : named;
  // Without a time of its own, what tells this wake from another with the same fields is its other plain values (not
  // the title, which may change, nor the hints): a missing `at` never merges two different wakes into one id.
  if (typeof p.at === "string") return identity;
  const plain = Object.entries(p).filter(([k, v]) => scalar(v) !== null && !["title", "next", "readNeeded", "readReason", "readNote"].includes(k)).sort(([a], [b]) => (a < b ? -1 : 1));
  return [...identity, plain];
}

/**
 * The delivery ID OpenBot deduplicates on: `gd1.` and the hash of the wake's identity (letters, digits and a dot, 68
 * characters). The same for every attempt of a wake, so a retry after a lost answer is a duplicate (HTTP 200), not
 * a second run. A `scope` (`notify test` gives its own) makes it a different one: a test of a wake never uses up the
 * id of the real delivery of that wake, nor the reverse.
 */
export function deliveryIdFor(wake, scope) {
  const identity = [wake?.version, ...wakeIdentity(wake?.payload)];
  return `gd1.${createHash("sha256").update(JSON.stringify(scope === undefined ? identity : [...identity, scope])).digest("hex")}`;
}

/** The `x-openbot-signature` value for these exact bytes. */
export function signBody(secret, timestamp, deliveryId, body) {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${deliveryId}.`).update(body).digest("hex");
  return `sha256=${digest}`;
}
