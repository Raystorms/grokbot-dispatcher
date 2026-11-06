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

/**
 * A routine's signing secret as OpenBot makes it: `whsec_` and base64url characters (43 today). The length is only
 * bounded, so a longer secret OpenBot may make later still works, and a cut-off paste is still caught.
 */
const SECRET_RE = /^whsec_[A-Za-z0-9_-]{22,256}$/;

/** Validate a pasted signing secret; throws without ever putting the value in the message. */
export function validateSecret(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("OpenBot signing secret is empty");
  if (!SECRET_RE.test(value)) {
    throw new Error("OpenBot signing secret must be the routine's secret: whsec_ followed by letters, digits, - or _ (copy all of it)");
  }
  return value;
}

/**
 * Fields left out of `data`, in this order, until the body fits MAX_BODY_BYTES: what other threads' wakes carried
 * and the bulky blocks first, the small ones (`jobs`, `usage`) last, so one is not dropped for another's size.
 */
const OMIT_ORDER = ["pooled", "group", "foldedEnds", "result", "jobs", "usage"];

/** What is kept when that is not enough: the routing fields (strings cut to SCALAR_MAX) and the small blocks a bot must see. */
const KEEP_SCALARS = ["bot", "threadId", "title", "projectId", "status", "reason", "at", "resend", "final", "capWake", "next"];
const KEEP_BLOCKS = ["question", "approval", "merge", "auth"];
const SCALAR_MAX = 500;
const BLOCK_MAX_BYTES = 8 * 1024;

/** The `readReason` of a wake with something left out: the payload's own hints were worked out before the cut. */
export const TRIMMED_READ_REASON = "payload-trimmed";

/**
 * The envelope's bytes and what was left out of `data` (listed in `data.omitted`). A wake that does not fit has
 * blocks dropped in OMIT_ORDER, only as many as needed, and then (what a bot must still be told: a question, an
 * approval) keeps only the routing fields and the small blocks. Either way `readNeeded` is true with
 * `readReason: "payload-trimmed"`, so the bot reads the thread for the rest. The minimal form is always under the
 * limit (about 16 KB of fields, 32 KB of blocks at most), so a wake is never dropped for its size.
 */
export function buildBody(wake) {
  const at = Date.parse(wake.payload?.at ?? "");
  const envelope = (data) =>
    Buffer.from(JSON.stringify({ type: openbotEventType(wake.version), ...(Number.isFinite(at) ? { occurredAt: new Date(at).toISOString() } : {}), data }), "utf8");
  let data = { ...wake.payload };
  let body = envelope(data);
  if (body.length <= MAX_BODY_BYTES) return { body, omitted: [] };
  const omitted = [];
  const trimmed = () => envelope({ ...data, omitted: [...omitted], readNeeded: true, readReason: TRIMMED_READ_REASON });
  for (const field of OMIT_ORDER) {
    if (!(field in data)) continue;
    delete data[field];
    omitted.push(field);
    body = trimmed();
    if (body.length <= MAX_BODY_BYTES) return { body, omitted };
  }
  const kept = {};
  for (const key of KEEP_SCALARS) if (key in wake.payload) kept[key] = typeof wake.payload[key] === "string" ? wake.payload[key].slice(0, SCALAR_MAX) : wake.payload[key];
  for (const key of KEEP_BLOCKS) if (key in wake.payload && Buffer.byteLength(JSON.stringify(wake.payload[key])) <= BLOCK_MAX_BYTES) kept[key] = wake.payload[key];
  data = kept;
  const all = Object.keys(wake.payload).filter((k) => !(k in kept) && k !== "readNeeded" && k !== "readReason");
  omitted.splice(0, omitted.length, ...all);
  return { body: trimmed(), omitted };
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
  if (res.error === HTTP_401_SKEW) return "This computer's clock is more than a minute off OpenBot's (HTTP 401): correct the clock";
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

/** The error of a 401 whose answer shows this computer's clock is off: tried again, as the clock may be fixed meanwhile. */
const HTTP_401_SKEW = "HTTP 401 (clock)";
const SKEW_MS = 60_000;

/** Whether the answer's `Date` is more than SKEW_MS from `nowMs`: the host refuses timestamps over 5 minutes off. */
function clockSkewed(res, nowMs) {
  const served = Date.parse(res.headers?.get?.("date") ?? "");
  return Number.isFinite(served) && Math.abs(served - nowMs) > SKEW_MS;
}

/** 202 accepted and 200 duplicate are delivered; 429 and 5xx are tried again later; the rest are final (a 401 over a skewed clock excepted). */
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

  /** A save's pasted values (`key` is the pasted secret): the config, or why not. A header is Grok Bot's (setupConnector refuses one). */
  fromSetup({ url, key }) {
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
    const nowMs = (deps.now ?? Date.now)();
    const timestamp = String(Math.floor(nowMs / 1000));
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
      // The body is not read: let go of it so the connection is free for the next wake.
      try {
        await res.body?.cancel();
      } catch {
        /* already closed */
      }
      if (res.status === 200 || res.status === 202) return { ok: true, status: res.status };
      if (res.status === 401 && clockSkewed(res, nowMs)) return { ok: false, retryable: true, status: 401, error: HTTP_401_SKEW };
      return { ok: false, retryable: isRetryableStatus(res.status), status: res.status, error: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, retryable: true, error: e?.name === "TimeoutError" ? "timeout" : "network error" };
    }
  },
};
