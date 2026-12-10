/** Number and time helpers shared by the usage modules and the session stores; a leaf that imports nothing. */

/** `n` held between `lo` and `hi`. NaN stays NaN. */
export const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/** `n` rounded to one decimal; NaN and -0 come out as 0 (the `|| 0`), so a percent never prints `-0` or `NaN`. */
export const round1 = (n) => Math.round(n * 10) / 10 || 0;

/** A percent for a reason or hold message: whole numbers bare (`40%`), others to one decimal (`12.3%`). */
export const fmtPct = (n) => (Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`);

/** A window's reset time as epoch milliseconds: a finite number as it is, a date string parsed, anything else (empty, unparseable, NaN) `null`. */
export function parseResetMs(value) {
  if (value == null || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/** `value` (what `parseResetMs` takes) as an ISO UTC string, or `null` when it isn't a time. */
export function isoUtc(value) {
  const ms = parseResetMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

/** `value` as an ISO UTC string when it is a string that parses as a time, else `fallback`. */
export const isoOr = (value, fallback) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : fallback);
