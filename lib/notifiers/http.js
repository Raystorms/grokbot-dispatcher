/**
 * What every webhook connector shares (grokbot.js, openbot.js): the URL rule, a safe description of the URL, which
 * failing answers are tried again, and what a failing answer said.
 */
import { redactSecrets } from "../redact.js";
import { oneLine } from "../text.js";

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

/** The most of a failing answer's body that is read (bytes) and shown (characters). */
const RESPONSE_READ_BYTES = 8 * 1024;
export const RESPONSE_SNIPPET_MAX = 240;
/** How long that body is waited for: the status is known, so a body that never ends must not hold up the retry. */
const RESPONSE_READ_MS = 1000;

/** The first RESPONSE_READ_BYTES of an answer's body as text, or what of it came before it broke off or RESPONSE_READ_MS passed; the rest is let go of. */
async function bodyStart(res) {
  const reader = res.body?.getReader?.();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, RESPONSE_READ_MS, { done: true })));
  try {
    while (size < RESPONSE_READ_BYTES) {
      const { done, value } = await Promise.race([reader.read(), late]);
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    // Broke off: what came is still worth showing.
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, RESPONSE_READ_BYTES).toString("utf8");
}

/** `s` percent-decoded, or as it is when it isn't validly encoded. */
function decoded(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * The parts of a webhook URL that may name or unlock its route, as sent and decoded: the path, the query, each query
 * value, and each path segment that isn't a plain word (`hooks` may well be in an answer's own text).
 */
function privateUrlParts(url) {
  const { pathname, search } = new URL(url);
  const segments = pathname.split("/").filter((s) => s.length >= 6 && /[^a-z-]/.test(s));
  const values = search.slice(1).split("&").map((p) => p.slice(p.indexOf("=") + 1)).filter((v) => v.length >= 4);
  return [`${pathname}${search}`, search, pathname, ...segments, ...values].flatMap((s) => [s, decoded(s)]);
}

/**
 * What a failing answer said, for `notify test` and `watch.log`: `{ responseBody }`, one line of at most
 * RESPONSE_SNIPPET_MAX characters, or `{}` when it said nothing or could not be read (the status still stands).
 * A server may echo the request, so `secret` and the URL's private parts are taken out as they are, then
 * whatever else looks like a secret (redactSecrets).
 */
export async function failureBody(res, { url, secret }) {
  let text = await bodyStart(res);
  if (!text) return {};
  // Longest first, so a part never breaks up a longer one it is in. The value without its scheme too: `Bearer <key>` may be echoed as the key alone.
  const hidden = [secret, secret.replace(/^\S+\s+/, ""), ...privateUrlParts(url)].filter((s) => s.length > 1).sort((a, b) => b.length - a.length);
  for (const s of hidden) text = text.replaceAll(s, "[redacted]").replaceAll(JSON.stringify(s).slice(1, -1), "[redacted]");
  // Redacted before it is cut: half a secret is not recognized as one.
  const safe = redactSecrets(oneLine(text.replace(/\p{C}/gu, " "), Infinity));
  return safe ? { responseBody: oneLine(safe, RESPONSE_SNIPPET_MAX).toWellFormed() } : {};
}

/** 408, 429 and 5xx are tried again later; every other failing status is final. */
export function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}
