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
import { READ_REASONS } from "../wake/hints.js";
import { isRetryableStatus, urlHost, validateWebhookUrl } from "./grokbot.js";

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

/** The `readReason` of a wake with something left out: the payload's own hints were worked out before the cut. */
export const TRIMMED_READ_REASON = READ_REASONS.trimmed;

/** `o` marked as cut: the bot must read the thread (the payload's own hints were worked out before the cut). */
const marked = (o, extra) => ({ ...o, ...extra, readNeeded: true, readReason: TRIMMED_READ_REASON });

const present = (v) => (Array.isArray(v) ? v.length > 0 : v && typeof v === "object" ? Object.keys(v).length > 0 : v !== undefined && v !== null);

/** A string cut to `max`, a number or boolean as it is, anything else nothing. */
const clip = (v, max) => (typeof v === "string" ? v.slice(0, max) : typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) ? v : undefined);

/** The small blocks a bot must see (a question, an approval, a merge result, an auth problem). */
const KEEP_BLOCKS = ["question", "approval", "merge", "auth"];
const ROUTING = ["bot", "threadId", "title", "projectId", "status", "reason", "at", "resend", "final", "capWake", "next"];

/** `src`'s routing fields (strings cut to `max`) and, when `blockBytes` allows, its small blocks that fit in it. */
function routing(src, { scalars, max, blockBytes }) {
  const out = {};
  for (const key of scalars) {
    const value = clip(src?.[key], max);
    if (value !== undefined) out[key] = value;
  }
  for (const key of KEEP_BLOCKS) if (blockBytes && present(src?.[key]) && Buffer.byteLength(JSON.stringify(src[key])) <= blockBytes) out[key] = src[key];
  return out;
}

/** A wake group member with a result or folded ends to cut (a member may be anything the watcher made: only objects are touched). */
const cuttable = (m) => Boolean(m) && typeof m === "object" && (present(m.result) || present(m.foldedEnds));
const withoutBulk = ({ result: _r, foldedEnds: _f, ...rest }) => marked(rest);

/**
 * What can be left out of a wake that is over the limit (each step only when the wake has something there): other
 * threads' wakes cut to their routing fields, wake group members to theirs without results, then the bulky blocks,
 * and the small ones (`jobs`, `usage`) last. Which step runs next: the first of these, in this order, whose block is big
 * enough to fix the excess alone, else the biggest block (see buildBody), so what is not the problem is left whole.
 */
const dropField = (name) => [name, (d) => present(d[name]), (d) => delete d[name]];
const TRIM_STEPS = [
  ["pooled", (d) => present(d.pooled), (d) => (d.pooled = d.pooled.map((e) => marked(routing(e, { scalars: ROUTING, max: 500, blockBytes: 8 * 1024 }))))],
  ["group", (d) => Array.isArray(d.group?.members) && d.group.members.some(cuttable), (d) => (d.group = { ...d.group, members: d.group.members.map((m) => (cuttable(m) ? withoutBulk(m) : m)) })],
  dropField("foldedEnds"),
  dropField("result"),
  dropField("jobs"),
  dropField("usage"),
];

/**
 * The last resorts, each smaller than the one before: routing fields, small blocks, a few pooled wakes' own routing
 * (and as many `threads` lines, plus the wake's own). The last keeps neither, so it always fits.
 */
const LEVELS = [
  { scalars: ROUTING, max: 500, blockBytes: 8 * 1024, pooled: 20 },
  { scalars: ROUTING, max: 100, blockBytes: 2 * 1024, pooled: 5 },
  { scalars: ["bot", "threadId", "status", "at", "next"], max: 100, blockBytes: 0, pooled: 0 },
];
const POOLED_ROUTING = { scalars: ["threadId", "status", "at", "next"], max: 100, blockBytes: 0 };
/** A `threads` line of a pooled wake, as the last resorts keep it. */
const THREAD_LINE = { scalars: ["threadId", "title", "status", "next"], max: 100, blockBytes: 0 };

/** wake -> its built body: every attempt of a delivery sends the same bytes (only the timestamp and signature differ). */
const BUILT = new WeakMap();

/**
 * The envelope's bytes and what was cut from `data` (named in `data.omitted`). A wake that does not fit is trimmed
 * step by step (TRIM_STEPS), then, for what a bot must still be told (a question, an approval), cut to the routing
 * fields and small blocks (LEVELS; the last always fits, as its few strings are cut, so a wake is never dropped for its
 * size). Either way `readNeeded` is true with `readReason: "payload-trimmed"`, so the bot reads the thread for the rest.
 */
export function buildBody(wake) {
  const cached = BUILT.get(wake);
  if (cached) return cached;
  const at = Date.parse(wake.payload?.at ?? "");
  const type = openbotEventType(wake.version);
  // The envelope as JSON text: sizes are read off the text, and only the form that is sent is made into bytes.
  const envelope = (data) => JSON.stringify({ type, ...(Number.isFinite(at) ? { occurredAt: new Date(at).toISOString() } : {}), data });
  const fits = (text) => Buffer.byteLength(text) <= MAX_BODY_BYTES;
  const done = (text, omitted) => {
    const built = { body: Buffer.from(text, "utf8"), omitted };
    BUILT.set(wake, built);
    return built;
  };
  const whole = envelope(wake.payload);
  if (fits(whole)) return done(whole, []);
  const data = { ...wake.payload };
  const omitted = [];
  // What each block weighs, measured once: trimming one block does not change another's.
  const weight = new Map(TRIM_STEPS.filter(([name, has]) => has(data)).map(([name]) => [name, Buffer.byteLength(JSON.stringify(data[name]))]));
  let size = Buffer.byteLength(whole);
  while (weight.size) {
    const excess = size - MAX_BODY_BYTES;
    const todo = TRIM_STEPS.filter(([name]) => weight.has(name));
    let pick = todo.find(([name]) => weight.get(name) >= excess);
    pick ??= todo.reduce((big, step) => (weight.get(step[0]) > weight.get(big[0]) ? step : big));
    const [name, , trim] = pick;
    trim(data);
    weight.delete(name);
    omitted.push(name);
    const text = envelope(marked(data, { omitted: [...omitted] }));
    if (fits(text)) return done(text, omitted);
    size = Buffer.byteLength(text);
  }
  let last = null;
  for (const level of LEVELS) {
    // A pooled wake's `threads` (every thread it covers, its own first) stays first, cut like `pooled`.
    const threads = level.pooled && present(wake.payload.threads) ? { threads: wake.payload.threads.slice(0, level.pooled + 1).map((e) => routing(e, THREAD_LINE)) } : {};
    const kept = { ...threads, ...routing(wake.payload, level) };
    if (level.pooled && present(wake.payload.pooled)) kept.pooled = wake.payload.pooled.slice(0, level.pooled).map((e) => routing(e, POOLED_ROUTING));
    const names = Object.keys(wake.payload).filter((k) => kept[k] !== wake.payload[k] && k !== "readNeeded" && k !== "readReason");
    last = { text: envelope(marked(kept, { omitted: names })), names };
    if (fits(last.text)) break;
  }
  return done(last.text, last.names);
}

const scalar = (v) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : null);

/**
 * What makes a wake the same wake: who, which thread, which state, when it was reached, and how often it was
 * re-sent (a wake with no `at` of its own: its other plain fields too). A retry of the same wake rebuilds the rest (usage, result, folded ends) and may differ in those; a
 * re-send (`resend`), a final wake and each job-cap wake are separate deliveries. Other wakes (merge result, auth)
 * add what tells one from the next.
 */
function wakeIdentity(payload) {
  const p = payload ?? {};
  const named = [p.bot, p.threadId, p.status, p.reason, p.at, p.resend, p.final, p.capWake, p.merge?.repo, p.merge?.pr, p.merge?.headSha, p.merge?.outcome, p.auth?.problem, p.auth?.expiresAt].map(scalar);
  // Without a time of its own, what tells this wake from another with the same fields is its other plain values (not
  // the title, which may change, nor the hints): a missing `at` never merges two different wakes into one id.
  if (typeof p.at === "string") return named;
  const plain = Object.entries(p).filter(([k, v]) => scalar(v) !== null && !["title", "next", "readNeeded", "readReason"].includes(k)).sort(([a], [b]) => (a < b ? -1 : 1));
  return [...named, plain];
}

/**
 * The delivery ID OpenBot deduplicates on: `gd1.` and the hash of the wake's identity (letters, digits and a dot, 68
 * characters). The same for every attempt of a wake, so a retry after a lost answer is a duplicate (HTTP 200), not
 * a second run. A `scope` (`notify test` gives its own) makes it a different one: a test of a wake never uses up the
 * id of the real delivery of that wake, nor the reverse.
 */
export function deliveryIdFor(wake, scope) {
  const identity = [wake?.version, ...wakeIdentity(wake?.payload)];
  return `gd1.${createHash("sha256").update(JSON.stringify(scope === undefined ? identity : [...identity, scope])).digest("hex")}`;
}

/** The `x-openbot-signature` value for these exact bytes. */
export function signBody(secret, timestamp, deliveryId, body) {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${deliveryId}.`).update(body).digest("hex");
  return `sha256=${digest}`;
}

/** The error of a 401 whose answer shows this computer's clock is off: tried again, as the clock may be fixed meanwhile. */
const HTTP_401_SKEW = "HTTP 401 (clock)";
const SKEW_MS = 5 * 60_000;

/** What each failing answer means, for the setup page's test (a timeout or a network error is the page's to say). */
function failureMessage(res) {
  if (res.error === HTTP_401_SKEW) return "This computer's clock is more than 5 minutes off OpenBot's (HTTP 401): correct the clock";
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

/** Whether the answer's `Date` is more than SKEW_MS (the host's own window) from `nowMs`: a 401 then is the clock's doing, not the secret's. */
function clockSkewed(res, nowMs) {
  const served = Date.parse(res.headers?.get?.("date") ?? "");
  return Number.isFinite(served) && Math.abs(served - nowMs) > SKEW_MS;
}

export const openbotNotifier = {
  type: "openbot",
  wakeVersions: [1],

  /** What the setup page and prompt call it and its secret. */
  setup: {
    label: "OpenBot",
    secretLabel: "Signing secret",
    secretPlaceholder: "whsec_…",
    secretPrompt: "OpenBot signing secret (whsec_…, hidden): ",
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
    return { urlHost: urlHost(entry.url), secretSet: Boolean(entry.secret), eventType: openbotEventType(openbotNotifier.wakeVersions[0]) };
  },

  failureMessage,

  async deliver(wake, entry, deps = {}) {
    const fetchImpl = deps.fetch ?? fetch;
    let built;
    try {
      built = buildBody(wake);
    } catch {
      // A payload JSON can't hold: the same on every attempt, so not tried again.
      return { ok: false, retryable: false, error: "wake not encodable" };
    }
    const nowMs = (deps.now ?? Date.now)();
    const timestamp = String(Math.floor(nowMs / 1000));
    const deliveryId = deliveryIdFor(wake, deps.deliveryScope);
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
      await res.body?.cancel?.().catch(() => {});
      if (res.ok) return { ok: true, status: res.status };
      if (res.status === 401 && clockSkewed(res, nowMs)) return { ok: false, retryable: true, status: 401, error: HTTP_401_SKEW };
      return { ok: false, retryable: isRetryableStatus(res.status), status: res.status, error: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, retryable: true, error: e?.name === "TimeoutError" ? "timeout" : "network error" };
    }
  },
};
