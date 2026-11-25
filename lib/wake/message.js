import { redactStrict } from "../redact.js";
import { cutText, RESULT_TEXT_MAX } from "../text.js";

/**
 * A run's last message as a wake carries it (`result.lastMessage`, `foldedEnds[].lastMessage`), and how it says it
 * was cut. A message goes out whole; only a runaway guard (RESULT_TEXT_MAX), a session's hook (which keeps as much),
 * a wake's budget for earlier turns' messages or a connector's size limit (lib/notifiers/) ever cuts one, and never
 * silently: the block says how much is missing, and the wake's `readNote` (lib/wake/hints.js) says it in words.
 * `text` is only ever the message's own first characters (redacted), never anything added to it.
 *
 * Block: `{ text, truncated, complete, chars, missingChars?, at }`
 *   complete      the text is the whole message (the opposite of `truncated`)
 *   chars         the whole message's length in characters
 *   missingChars  when cut: how many of the message's characters are missing, counted on the message itself (to
 *                 within a secret's length where the cut falls in one; left out when nobody knows, e.g. a hook from
 *                 before it counted them)
 */

/**
 * How many characters of `raw` its redacted first `keptLength` characters stand for: redaction changes a text's
 * length, so what is missing is counted on the message itself, not on its redacted form. Found by halving the range:
 * a prefix that ends inside a secret is not redacted yet, so near one the count is off by up to that secret's length.
 */
export function rawCharsKept(raw, keptLength) {
  const text = String(raw ?? "");
  if (redactStrict(text).length <= keptLength) return text.length;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (redactStrict(text.slice(0, mid)).length <= keptLength) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * `message` (a projection's `assistant_message` item: `text`; `truncated?`, `chars?` and `missingChars?` when a
 * session's hook cut it before it got here; `completedAt`/`updatedAt`) as a wake block: redacted, whole up to `max`
 * characters, else cut there and said so. Redaction runs on a window a little past the cut (a secret straddling it
 * still matches), never the whole text.
 */
export function wakeMessage(message, max = RESULT_TEXT_MAX) {
  const raw = String(message?.text ?? "").trim();
  const window = raw.slice(0, max + 256);
  const cut = cutText(redactStrict(window), max);
  const at = message?.completedAt ?? message?.updatedAt ?? null;
  const cutBefore = message?.truncated === true;
  if (!cut.truncated && window.length === raw.length && !cutBefore) return { text: cut.text, truncated: false, complete: true, chars: raw.length, at };
  const missingHere = cut.truncated || window.length < raw.length ? raw.length - rawCharsKept(window, cut.text.length) : 0;
  const before = cutBefore ? (Number.isInteger(message.missingChars) ? message.missingChars : null) : 0;
  const missing = before === null ? null : before + missingHere;
  // The whole length as the hook saw it; else what arrived and what was left out before it did (at least what arrived).
  const chars = cutBefore && Number.isInteger(message.chars) && message.chars >= raw.length ? message.chars : raw.length + (before ?? 0);
  return cutBlock(cut.text, { chars, missing, at });
}

function cutBlock(text, { chars, missing, at }) {
  return { text, truncated: true, complete: false, chars, ...(missing !== null ? { missingChars: Math.max(1, missing) } : {}), at };
}

/**
 * `block` (a wakeMessage) cut again to its first `keep` characters (not splitting a surrogate pair), with what is
 * missing counted from the whole message: for a connector that must make a wake smaller. The block holds no raw text,
 * so the part cut here is counted in its redacted characters (a redacted secret in it counts as its `[redacted]`).
 */
export function recutMessage(block, keep) {
  const own = String(block?.text ?? "");
  const kept = cutText(own, Math.max(0, keep), Infinity).text;
  const before = block?.complete === false || block?.truncated === true;
  const missing = before && !Number.isInteger(block.missingChars) ? null : (before ? block.missingChars : 0) + (own.length - kept.length);
  return cutBlock(kept, { chars: block?.chars ?? own.length, missing, at: block?.at ?? null });
}

/**
 * `payload` with its `result.lastMessage` cut (recutMessage) to the most characters for which `fits(payload)` holds,
 * found by halving the range: for a connector with a size limit. Null when it has no message text, or even an empty
 * one doesn't fit.
 */
export function cutMessageToFit(payload, fits) {
  const block = payload?.result?.lastMessage;
  if (!block || typeof block !== "object" || typeof block.text !== "string") return null;
  // An empty message has nothing to cut.
  if (!block.text && block.complete !== false && block.truncated !== true) return null;
  const withMessage = (keep) => ({ ...payload, result: { ...payload.result, lastMessage: recutMessage(block, keep) } });
  if (!fits(withMessage(0))) return null;
  let lo = 0;
  // A whole message is cut by at least a character: one that fits whole needs no cut.
  let hi = block.text.length - (block.complete === false || block.truncated === true ? 0 : 1);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(withMessage(mid))) lo = mid;
    else hi = mid - 1;
  }
  return withMessage(lo);
}
