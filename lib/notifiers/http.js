/**
 * What every webhook connector shares (grokbot.js, openbot.js): the URL rule, a safe description of the URL, which
 * failing answers are tried again, and when a refused signature is the clock's doing.
 */

/** A pasted webhook URL, validated: https, or http only on this computer. Throws a message without the URL. */
export function validateWebhookUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("Webhook URL is empty");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Webhook URL is not a valid URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Webhook URL must use https:// (http:// only for localhost)");
  }
  return url.toString();
}

/** The host of a webhook URL for a description: never the path, query or key; null when it is not a URL. */
export function urlHost(raw) {
  try {
    return new URL(raw).host;
  } catch {
    return null;
  }
}

/** What a failed setup test says when its connector has nothing more telling for that answer. */
export function deliveryFailedMessage(res) {
  return `Delivery failed${res?.status ? ` — HTTP ${res.status}` : ""}`;
}

/** A non-null object (an array too): what a connector may look inside. */
export const isObject = (m) => Boolean(m) && typeof m === "object";

/** 408, 429 and 5xx are tried again later; every other failing status is final. */
export function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

/** The error of a 401 whose answer shows this computer's clock is off: tried again, as the clock may be fixed meanwhile. */
export const HTTP_401_SKEW = "HTTP 401 (clock)";
const SKEW_MS = 5 * 60_000;

/** Whether the answer's `Date` is more than SKEW_MS (how old a signature may usually be) from `nowMs`: a signed request's 401 then is the clock's doing, not the secret's. */
export function clockSkewed(res, nowMs) {
  const served = Date.parse(res.headers?.get?.("date") ?? "");
  return Number.isFinite(served) && Math.abs(served - nowMs) > SKEW_MS;
}
