/** Small text helpers shared across layers; depends on nothing. */

/** The text of a UUID (any case, 8-4-4-4-12 hex digits), for building a longer pattern; `UUID_RE` is the whole-string test. */
export const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const UUID_RE = new RegExp(`^${UUID_PATTERN}$`, "i");

/** A bot id as a key, and whether two name the same bot: ids are compared without case. */
export const botKey = (bot) => String(bot ?? "").toLowerCase();
export const sameBot = (a, b) => botKey(a) === botKey(b);

/** `text` on one line (whitespace runs collapsed, trimmed), cut to `max` characters with an ellipsis. */
export function oneLine(text, max) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * `cutText`'s defaults, and a wake's cap on a plan it carries (lib/wake/result.js). A message has no cap: it goes out
 * whole or not at all (lib/wake/message.js).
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

/** `words` in groups of at most `maxChars` characters each (spaces and quotes counted), for command lines that have a limit. */
export function inGroups(words, maxChars) {
  const groups = [];
  let size = Infinity;
  for (const word of words) {
    if (size + word.length + 3 > maxChars) {
      groups.push([]);
      size = 0;
    }
    groups.at(-1).push(word);
    size += word.length + 3;
  }
  return groups;
}
