/** Small text helpers shared across layers; depends on nothing. */

/** `text` on one line (whitespace runs collapsed, trimmed), cut to `max` characters with an ellipsis. */
export function oneLine(text, max) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * The wake result's caps, and `cutText`'s defaults. Final reports fit whole: a cut message makes the bot spend a
 * `read` on the thread (`readNeeded`, lib/wake/hints.js) to get the same text, and the webhook takes the whole body,
 * so this is only a guard against a runaway message.
 */
export const RESULT_TEXT_MAX = 32_000;
/** Serialized UTF-8 bytes, the runaway guard: 32000 characters of CJK are 96 KB; control characters escape to 6 bytes each. */
export const RESULT_TEXT_MAX_BYTES = 96_000;

/** Cut to `max` characters and `maxBytes` serialized (JSON, UTF-8) bytes, without splitting a surrogate pair. */
export function cutText(text, max = RESULT_TEXT_MAX, maxBytes = RESULT_TEXT_MAX_BYTES) {
  let s = String(text ?? "");
  let truncated = false;
  if (s.length > max) {
    s = s.slice(0, max);
    truncated = true;
  }
  // Measured as serialized (JSON escapes a control character to 6 bytes), the size that is sent.
  while (Buffer.byteLength(JSON.stringify(s), "utf8") - 2 > maxBytes) {
    s = s.slice(0, Math.floor(s.length * 0.9));
    truncated = true;
  }
  if (truncated && /[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
  return { text: s, truncated };
}
