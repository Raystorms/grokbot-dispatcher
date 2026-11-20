/** Small text helpers shared across layers; depends on nothing. */

/** `text` on one line (whitespace runs collapsed, trimmed), cut to `max` characters with an ellipsis. */
export function oneLine(text, max) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
