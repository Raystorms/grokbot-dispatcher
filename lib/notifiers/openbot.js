/**
 * `openbot` connector: POST each wake as a signed event to an OpenBot webhook routine. Config
 * `{ url, secret }` (a bot's notify.json entry with `"type": "openbot"`). One attempt per call; retries and
 * back-off are the caller's (lib/notify-send.js).
 *
 * The request, as OpenBot's host verifies it:
 *   POST <url>, Content-Type: application/json, body at most 64 KiB:
 *     { "type": "grokbot-dispatcher.wake.v<wake version>", "occurredAt": <the wake's `at`>, "data": <the wake's payload> }
 *   x-openbot-timestamp    Unix seconds, new on every attempt (the host accepts +-5 minutes)
 *   x-openbot-delivery-id  the same for every attempt and re-delivery of one logical wake (deliveryIdFor)
 *   x-openbot-signature    "sha256=" + hex HMAC-SHA256 of `<timestamp>.<delivery id>.<the body bytes sent>`,
 *                          keyed with the routine's signing secret, the whole `whsec_…` string as UTF-8
 *                          (not base64-decoded: that is the Standard Webhooks format, a different header).
 * The signature is made over the very bytes handed to `fetch` (a Buffer, never a string it could re-encode).
 */
import { createHash, createHmac } from "node:crypto";
import { validateWebhookUrl } from "./grokbot.js";

/** The event `type` of a wake in wake format `version`: what a routine's "event type" filter matches. */
export function openbotEventType(version) {
  return `grokbot-dispatcher.wake.v${version}`;
}

/** The largest body OpenBot accepts, in bytes. */
export const MAX_BODY_BYTES = 64 * 1024;

/** A routine's signing secret as OpenBot makes it: `whsec_` and 43 base64url characters. */
const SECRET_RE = /^whsec_[A-Za-z0-9_-]{43}$/;

/** Validate a pasted signing secret; throws without ever putting the value in the message. */
export function validateSecret(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("OpenBot signing secret is empty");
  if (!SECRET_RE.test(value)) {
    throw new Error("OpenBot signing secret must be the routine's secret: whsec_ followed by 43 letters, digits, - or _ (copy all of it)");
  }
  return value;
}

/**
 * Fields left out of `data`, in this order, until the body fits MAX_BODY_BYTES: what other threads' wakes carried
 * and the bulky blocks first, the small ones (`jobs`, `usage`) last, so one is not dropped for another's size. The
 * wake's `readNeeded` / `next` hints tell the bot to read the thread for what is missing.
 */
const OMIT_ORDER = ["pooled", "group", "foldedEnds", "result", "jobs", "usage"];

/** The envelope's bytes, or null when even the reduced payload is over the limit. */
export function buildBody(wake) {
  const data = { ...wake.payload };
  const omitted = [];
  const at = Date.parse(wake.payload?.at ?? "");
  const encode = () =>
    Buffer.from(JSON.stringify({ type: openbotEventType(wake.version), ...(Number.isFinite(at) ? { occurredAt: new Date(at).toISOString() } : {}), data }), "utf8");
  let body = encode();
  for (const field of OMIT_ORDER) {
    if (body.length <= MAX_BODY_BYTES) break;
    if (!(field in data)) continue;
    delete data[field];
    omitted.push(field);
    data.omitted = [...omitted];
    body = encode();
  }
  return body.length <= MAX_BODY_BYTES ? { body, omitted } : null;
}

const scalar = (v) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : null);

/**
 * What makes a wake the same wake: who, which thread, which state, when it was reached, and how often it was
 * re-sent. A retry of the same wake rebuilds the rest (usage, result, folded ends) and may differ in those; a
 * re-send (`resend`), a final wake and each job-cap wake are separate deliveries. Other wakes (merge result, auth)
 * add what tells one from the next.
 */
function wakeIdentity(payload) {
  const p = payload ?? {};
  return [p.bot, p.threadId, p.status, p.at, p.resend, p.final, p.capWake, p.merge?.repo, p.merge?.pr, p.merge?.headSha, p.merge?.outcome, p.auth?.problem, p.auth?.expiresAt].map(scalar);
}

/**
 * The delivery ID OpenBot deduplicates on: `gd1.` and the hash of the wake's identity (letters, digits and a dot, 68
 * characters). The same for every attempt of a wake, so a retry after a lost answer is a duplicate (HTTP 200), not
 * a second run.
 */
export function deliveryIdFor(wake) {
  return `gd1.${createHash("sha256").update(JSON.stringify([wake?.version, ...wakeIdentity(wake?.payload)])).digest("hex")}`;
}

/** The `x-openbot-signature` value for these exact bytes. */
export function signBody(secret, timestamp, deliveryId, body) {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${deliveryId}.`).update(body).digest("hex");
  return `sha256=${digest}`;
}

/** What each failing status means, for the setup page's test. */
function failureMessage(res, { timeoutMs } = {}) {
  if (res.error === "timeout") return `OpenBot did not answer within ${(timeoutMs ?? 15_000) / 1000} s`;
  if (res.error === "network error") return "The URL could not be reached";
  if (res.error === "payload too large") return "The wake is larger than OpenBot accepts (64 KiB)";
  switch (res.status) {
    case 401:
      return "OpenBot refused the signature (HTTP 401): the signing secret is wrong, or this computer's clock is more than 5 minutes off";
    case 404:
      return "OpenBot doesn't know this URL (HTTP 404): check the URL, or the routine was deleted";
    case 413:
      return "OpenBot refused the wake as too large (HTTP 413)";
    case 503:
      return "The OpenBot host is offline or busy (HTTP 503): try again when it is running";
    default:
      return `Delivery failed${res.status ? ` — HTTP ${res.status}` : ""}`;
  }
}

/** 202 accepted and 200 duplicate are delivered; 429 and 5xx are tried again later; the rest are final. */
function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

export const openbotNotifier = {
  type: "openbot",
  wakeVersions: [1],

  /** What the setup page and prompt call it and its secret. */
  setup: {
    label: "OpenBot",
    secretLabel: "Signing secret",
    secretPlaceholder: "whsec_…",
    savedText: "signing secret set ✓",
    hint: "Paste the OpenBot routine's Webhook URL and its signing secret (whsec_…, shown once when it is made). The secret is saved on this computer only and is never shown again.",
  },

  /** Validated `{ url, secret }`; throws (never with the secret in the message) when unusable. */
  normalizeConfig(entry) {
    return { url: validateWebhookUrl(entry.url), secret: validateSecret(entry.secret) };
  },

  /** A save's pasted values (`key` is the pasted secret): the config, or why not. `--header` is Grok Bot's. */
  fromSetup({ url, key, header }) {
    if (header) throw new Error("--header is for the grokbot connector; the openbot one signs its requests");
    return openbotNotifier.normalizeConfig({ url, secret: key });
  },

  /** Safe description: host only, never the path (it names the route), query, or secret. */
  describe(entry) {
    let host = null;
    try {
      host = new URL(entry.url).host;
    } catch {
      host = null;
    }
    return { urlHost: host, secretSet: Boolean(entry.secret), eventType: openbotEventType(openbotNotifier.wakeVersions[0]) };
  },

  failureMessage,

  async deliver(wake, entry, deps = {}) {
    const fetchImpl = deps.fetch ?? fetch;
    const built = buildBody(wake);
    if (!built) return { ok: false, retryable: false, error: "payload too large" };
    const timestamp = String(Math.floor((deps.now ?? Date.now)() / 1000));
    const deliveryId = deliveryIdFor(wake);
    try {
      const res = await fetchImpl(entry.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-openbot-timestamp": timestamp,
          "x-openbot-delivery-id": deliveryId,
          "x-openbot-signature": signBody(entry.secret, timestamp, deliveryId, built.body),
        },
        body: built.body,
        // A redirect would hand the signed body to another address: it is an answer, not a path to follow.
        redirect: "manual",
        signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
      });
      if (res.status === 200 || res.status === 202) return { ok: true, status: res.status };
      return { ok: false, retryable: isRetryableStatus(res.status), status: res.status, error: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, retryable: true, error: e?.name === "TimeoutError" ? "timeout" : "network error" };
    }
  },
};
