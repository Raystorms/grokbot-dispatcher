import { redactStrict } from "../redact.js";
import { cutText, RESULT_TEXT_MAX } from "../text.js";

/**
 * A run's last message as a wake carries it (`result.lastMessage`, `foldedEnds[].lastMessage`), and how it says it
 * was cut. A message goes out whole; only a runaway guard (RESULT_TEXT_MAX), a session's hook (which keeps as much)
 * or a connector's size limit (lib/notifiers/openbot.js) ever cuts one, and then never silently: the text itself ends
 * with a plain cutMarker naming how much is missing, so whoever the text is handed on to sees the cut too.
 *
 * Block: `{ text, truncated, complete, chars, missingChars?, at }`
 *   complete      the text is the whole message (the opposite of `truncated`)
 *   chars         the whole message's length in characters
 *   missingChars  when cut: how many characters are missing (left out when nobody knows, e.g. a hook that cut it
 *                 without saying how long it was)
 */

/** The line a cut message's text ends with. `missing`: characters left out, or null when unknown. */
export function cutMarker(missing) {
  return Number.isInteger(missing) && missing > 0
    ? `\n\n[Cut: the last ${missing.toLocaleString("en-US")} characters of this message are missing. Read the thread for the rest.]`
    : "\n\n[Cut: the rest of this message is missing. Read the thread for it.]";
}

/** A cut block: `kept` (the message's first characters, redacted) and the marker, with how much is missing. */
function cutBlock(kept, { chars, missing, at }) {
  return { text: `${kept}${cutMarker(missing)}`, truncated: true, complete: false, chars, ...(missing !== null ? { missingChars: missing } : {}), at };
}

/**
 * `message` (a projection's `assistant_message` item: `text`, `truncated?` and `chars?` when something before the
 * wake cut it, `completedAt`/`updatedAt`) as a wake block: redacted, whole up to `max` characters, else cut and
 * marked. Redaction runs on a window a little past the cut (a secret straddling it still matches), never the whole text.
 */
export function wakeMessage(message, max = RESULT_TEXT_MAX) {
  const raw = String(message?.text ?? "").trim();
  const window = raw.slice(0, max + 256);
  const cut = cutText(redactStrict(window), max);
  const at = message?.completedAt ?? message?.updatedAt ?? null;
  const cutBefore = message?.truncated === true;
  // A hook that cut the message says how long it was; else the length is what reached the wake.
  const chars = cutBefore && Number.isInteger(message.chars) && message.chars > raw.length ? message.chars : raw.length;
  if (!cut.truncated && window.length === raw.length && !cutBefore) return { text: cut.text, truncated: false, complete: true, chars, at };
  const known = !cutBefore || chars > raw.length;
  return cutBlock(cut.text, { chars, missing: known ? Math.max(1, chars - cut.text.length) : null, at });
}

/** The message's own text, without the marker a cut block ends with. */
function keptText(block) {
  const text = String(block?.text ?? "");
  if (block?.complete !== false && block?.truncated !== true) return text;
  const marker = cutMarker(Number.isInteger(block.missingChars) ? block.missingChars : null);
  return text.endsWith(marker) ? text.slice(0, -marker.length) : text;
}

/**
 * `block` (a wakeMessage) cut again to its first `keep` characters (not splitting a surrogate pair), marked, with
 * what is missing counted from the whole message: for a connector that must make a wake smaller.
 */
export function recutMessage(block, keep) {
  const own = keptText(block);
  let kept = own.slice(0, Math.max(0, keep));
  if (/[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1);
  const before = block?.complete === false || block?.truncated === true;
  const knownBefore = !before || Number.isInteger(block.missingChars);
  const missing = knownBefore ? (before ? block.missingChars : 0) + (own.length - kept.length) : null;
  return cutBlock(kept, { chars: block?.chars ?? own.length, missing: missing === null ? null : Math.max(1, missing), at: block?.at ?? null });
}

/** The text's length without its cut marker, for a connector that must decide how far to cut. */
export const messageTextLength = (block) => keptText(block).length;

/**
 * `payload` with its `result.lastMessage` cut (recutMessage) to the most characters for which `fits(payload)` holds,
 * found by halving the range: for a connector with a size limit. Null when it has no message text, or even an empty
 * one doesn't fit.
 */
export function cutMessageToFit(payload, fits) {
  const block = payload?.result?.lastMessage;
  if (!block || typeof block !== "object" || typeof block.text !== "string") return null;
  const withMessage = (keep) => ({ ...payload, result: { ...payload.result, lastMessage: recutMessage(block, keep) } });
  if (!fits(withMessage(0))) return null;
  let lo = 0;
  // A whole message is cut by at least a character: one that fits whole needs no cut (and no marker).
  let hi = messageTextLength(block) - (block.complete === false || block.truncated === true ? 0 : 1);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(withMessage(mid))) lo = mid;
    else hi = mid - 1;
  }
  return withMessage(lo);
}
