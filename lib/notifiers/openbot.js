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
import { isDeepStrictEqual } from "node:util";
import { READ_REASONS, readNote } from "../wake/hints.js";
import { cutMessageToFit } from "../wake/message.js";
import { deliveryFailedMessage, isObject, isRetryableStatus, urlHost, validateWebhookUrl } from "./http.js";
import { deliveryIdFor, signBody } from "./openbot-id.js";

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
 * `o` marked as cut: the bot must read the thread. A wake (or carried entry) that already needed a read keeps its own
 * `readReason` (the more telling one); one that didn't gets `fallback` (`payload-trimmed`, or `message-truncated` when
 * its message was cut). `omitted` says what was cut either way.
 */
const marked = (o, extra, fallback = READ_REASONS.trimmed) => ({ ...o, ...extra, readNeeded: true, readReason: o.readNeeded === true && typeof o.readReason === "string" ? o.readReason : fallback });

/** The wake itself marked as cut, its `readNote` saying so in a plain sentence (first, or after `threads`, as toWake puts it). */
const markedWake = (o, extra, fallback) => {
  const m = marked(o, extra, fallback);
  const note = readNote(m, m.readReason);
  return "readNote" in m ? { ...m, readNote: note } : { ...(m.threads ? { threads: m.threads } : {}), readNote: note, ...m };
};

const present = (v) => (Array.isArray(v) ? v.length > 0 : v && typeof v === "object" ? Object.keys(v).length > 0 : v !== undefined && v !== null);
const bytes = (v) => Buffer.byteLength(JSON.stringify(v) ?? "");

/** A string cut to `max`, a number, boolean or null as it is, anything else nothing. */
const clip = (v, max) => (typeof v === "string" ? v.slice(0, max) : v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) ? v : undefined);

/** `v` with every string cut to `max` characters and every list to its first 20 entries. */
const shorten = (v, max) =>
  typeof v === "string" ? v.slice(0, max) : Array.isArray(v) ? v.slice(0, 20).map((x) => shorten(x, max)) : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x, max)])) : v;

/** The small blocks a bot must see (a question, an approval, a merge result, an auth problem). */
const KEEP_BLOCKS = ["question", "approval", "merge", "auth"];
const ROUTING = ["bot", "threadId", "title", "projectId", "status", "reason", "at", "resend", "final", "capWake", "next"];
/** A carried wake's own read hints: kept on its cut form, so the reason it already had stands (see marked). */
const READ_HINTS = ["readNeeded", "readReason"];

/**
 * `src`'s routing fields (strings cut to `max`) and, when `blockBytes` allows, its small blocks: whole when they fit
 * in it, else with their text shortened until they do (a question's first words beat none), else left out.
 */
function routing(src, { scalars, max, blockBytes = 0 }) {
  const out = {};
  for (const key of scalars) {
    const value = clip(src?.[key], max);
    if (value !== undefined) out[key] = value;
  }
  if (!blockBytes) return out;
  for (const key of KEEP_BLOCKS) {
    if (!present(src?.[key])) continue;
    if (bytes(src[key]) <= blockBytes) {
      out[key] = src[key];
      continue;
    }
    const short = [2000, 500, 100].map((n) => shorten(src[key], n)).find((v) => bytes(v) <= blockBytes);
    if (short !== undefined) out[key] = short;
  }
  return out;
}

/** The read reason a shortened question or approval gives a wake that had none (see READ_REASONS). */
const SHORTENED_REASONS = { question: READ_REASONS.question, approval: READ_REASONS.approval };

/** A wake group member with a result or folded ends to cut (a member may be anything the watcher made: only objects are touched). */
const cuttable = (m) => isObject(m) && (present(m.result) || present(m.foldedEnds));
const withoutBulk = ({ result: _r, foldedEnds: _f, ...rest }) => marked(rest);

/**
 * What can be left out of a wake that is over the limit (each step only when the wake has something there): other
 * threads' wakes cut to their routing fields, wake group members to theirs without results, then the bulky blocks,
 * and the small ones (`jobs`, `usage`) last. Each step is [name, has, shrink]: shrink gives the block's new value
 * (undefined: the block goes). Which step runs next: the first of these, in this order, whose own saving fixes the
 * excess, else the one that saves most (see buildBody), so what is not the problem is left whole. A `result` with a
 * message is not dropped when its step is taken: its message is cut to fit (cutMessageToFit, lib/wake/message.js,
 * saying how much is missing), after the other steps when even an empty message doesn't fit yet, and the block goes
 * only when that is still not enough.
 */
const dropField = (name) => [name, (d) => present(d[name]), () => undefined];
const TRIM_STEPS = [
  ["pooled", (d) => present(d.pooled), (d) => d.pooled.map((e) => (isObject(e) ? marked(routing(e, { scalars: [...ROUTING, ...READ_HINTS], max: 500, blockBytes: 8 * 1024 })) : e))],
  ["group", (d) => Array.isArray(d.group?.members) && d.group.members.some(cuttable), (d) => ({ ...d.group, members: d.group.members.map((m) => (cuttable(m) ? withoutBulk(m) : m)) })],
  dropField("foldedEnds"),
  dropField("result"),
  dropField("jobs"),
  dropField("usage"),
];

/**
 * The last resorts, each smaller than the one before: routing fields, small blocks, a few pooled wakes' own routing.
 * Every level keeps a line for every thread the wake covers (`threads`, its own first) and for every group member, so
 * no carried thread is lost; the last keeps only their ids and states, and when even those don't fit (hundreds of
 * threads) as many as fit (the most that do), with `threadsCut` / `group.membersCut` saying how many are missing.
 */
const LEVELS = [
  { scalars: ROUTING, max: 500, blockBytes: 8 * 1024, pooled: 20 },
  { scalars: ROUTING, max: 100, blockBytes: 2 * 1024, pooled: 5 },
  { scalars: ["bot", "threadId", "status", "at", "next"], max: 100, blockBytes: 0, pooled: 0, bare: true },
];
const POOLED_ROUTING = { scalars: ["threadId", "status", "at", "next", ...READ_HINTS], max: 100 };
/** A carried thread's line at a level: its fields cut to 100 characters; at the bare level only its id and state. */
const lineOf = (scalars) => (level) => ({ scalars: level.bare ? scalars.filter((k) => !["title", "next", "at"].includes(k)) : scalars, max: 100 });
const THREAD_LINE = lineOf(["threadId", "title", "status", "next"]);
const MEMBER_LINE = lineOf(["threadId", "title", "state", "status", "at"]);

/** The bytes `markedWake` adds at most: `omitted` naming one more step (the longest name), the read hints and the note. */
const MARK_BYTES = Buffer.byteLength(JSON.stringify({ omitted: ["foldedEnds"], readNeeded: true, readReason: READ_REASONS.trimmed, readNote: readNote({}, READ_REASONS.trimmed) })) - 2;

const MESSAGE_CUT = "result.lastMessage"; // what `omitted` names when the wake's message was cut to fit (its `result` stays)

/**
 * The wake's own message cut to fit (cutMessageToFit), or null when even an empty one doesn't fit. Only the message
 * cut: the wake says `message-truncated`; with other blocks left out too, `payload-trimmed` (its readNote names both).
 */
function cutMessage(data, omitted, { envelope, fits, done }) {
  const names = [...omitted, MESSAGE_CUT];
  const text = (d) => envelope(markedWake(d, { omitted: names }, omitted.length ? READ_REASONS.trimmed : READ_REASONS.truncated));
  const cut = cutMessageToFit(data, (d) => fits(text(d)));
  return cut ? done(text(cut), names) : null;
}

/**
 * The trim steps (TRIM_STEPS) on `data`, naming each in `omitted`: the built body once it fits, else null with `data`
 * left as trimmed. Which step runs next: of those whose own saving fixes the excess, the one that loses least, else
 * the one that saves most. A `result` with a message keeps it: its plan goes first, then the message is cut to fit,
 * at once when that is enough; when even an empty message doesn't fit and the step was not enough alone, after each
 * further step; else the result goes.
 */
function trimSteps(data, omitted, ctx, wholeBytes) {
  const { envelope, fits, done } = ctx;
  // What each step would save, measured once: shrinking one block does not change another's.
  const steps = new Map();
  for (const [name, has, shrink] of TRIM_STEPS) {
    if (!has(data)) continue;
    const value = shrink(data);
    const saved = value === undefined ? bytes(data[name]) + Buffer.byteLength(name) + 4 : bytes(data[name]) - bytes(value);
    steps.set(name, { value, saved });
  }
  const hasMessage = () => typeof data.result?.lastMessage?.text === "string";
  let putOff = false;
  // The excess counts what marking the cut adds (MARK_BYTES), so a step chosen as enough is enough once marked.
  let size = wholeBytes + MARK_BYTES;
  while (steps.size) {
    const excess = size - MAX_BODY_BYTES;
    const todo = TRIM_STEPS.map(([name]) => name).filter((name) => steps.has(name));
    // Of the steps enough alone, the one that loses least (in TRIM_STEPS order on a tie); else the one that saves most.
    const enough = todo.filter((n) => steps.get(n).saved >= excess);
    const name = enough.length
      ? enough.reduce((least, n) => (steps.get(n).saved < steps.get(least).saved ? n : least))
      : todo.reduce((big, n) => (steps.get(n).saved > steps.get(big).saved ? n : big));
    const { value } = steps.get(name);
    steps.delete(name);
    if (name === "result" && hasMessage()) {
      // A plan (only there when one waits for approval) goes before the message is cut.
      if (present(data.result.plan)) {
        const { plan: _plan, ...rest } = data.result;
        data.result = rest;
        omitted.push("result.plan");
        const text = envelope(markedWake(data, { omitted: [...omitted] }));
        if (fits(text)) return done(text, omitted);
      }
      const sent = cutMessage(data, omitted, ctx);
      if (sent) return sent;
      // Enough alone, yet an empty message doesn't fit: the rest of the result (a plan, say) is the problem.
      if (!enough.includes(name)) {
        putOff = true;
        continue;
      }
    }
    if (value === undefined) delete data[name];
    else data[name] = value;
    omitted.push(name);
    const text = envelope(markedWake(data, { omitted: [...omitted] }));
    if (fits(text)) return done(text, omitted);
    const sent = putOff && hasMessage() ? cutMessage(data, omitted, ctx) : null;
    if (sent) return sent;
    size = Buffer.byteLength(text) + Buffer.byteLength(",\"foldedEnds\"");
  }
  if (!putOff || !hasMessage()) return null;
  // Every other step taken and the message still doesn't fit: its result goes.
  delete data.result;
  omitted.push("result");
  const text = envelope(markedWake(data, { omitted: [...omitted] }));
  return fits(text) ? done(text, omitted) : null;
}

/** wake -> its built body: every attempt of a delivery sends the same bytes (only the timestamp and signature differ). */
const BUILT = new WeakMap();

/**
 * The envelope's bytes and what was cut from `data` (named in `data.omitted`). A wake that does not fit is trimmed
 * step by step (trimSteps; the wake's own message cut to fit, not dropped), then, for what a bot must still be told
 * (a question, an approval, which threads it covers), it is cut to the routing fields, small blocks and one line per
 * carried thread (LEVELS; the last always fits, as its few strings are cut and its lines shortened until they fit,
 * so a wake is never dropped for its size). Either way
 * `readNeeded` is true (see marked) and `readNote` says what was cut, so the bot reads the thread for the rest.
 */
export function buildBody(wake) {
  const cached = BUILT.get(wake);
  if (cached) return cached;
  const payload = wake.payload ?? {};
  const at = Date.parse(payload.at ?? "");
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
  const data = { ...payload };
  const omitted = [];
  const ctx = { envelope, fits, done };
  const trimmed = trimSteps(data, omitted, ctx, Buffer.byteLength(whole));
  if (trimmed) return trimmed;
  // `threads` is toWake's (lib/wake/hints.js): every wake reaches a connector through it.
  const threads = Array.isArray(payload.threads) ? payload.threads.filter(isObject) : [];
  const members = Array.isArray(payload.group?.members) ? payload.group.members.filter(isObject) : [];
  /** The form a level keeps, with at most `keep` thread lines and as many member lines. */
  const form = (level, keep) => {
    const kept = {};
    if (threads.length) {
      kept.threads = threads.slice(0, keep).map((t) => routing(t, THREAD_LINE(level)));
      if (threads.length > keep) kept.threadsCut = threads.length - keep;
    }
    Object.assign(kept, routing(payload, level));
    if (level.pooled && present(payload.pooled)) kept.pooled = payload.pooled.filter(isObject).slice(0, level.pooled).map((e) => routing(e, POOLED_ROUTING));
    if (isObject(payload.group)) {
      kept.group = { ...routing(payload.group, { scalars: ["name", "complete"], max: 100 }), members: members.slice(0, keep).map((m) => routing(m, MEMBER_LINE(level))) };
      if (members.length > keep) kept.group.membersCut = members.length - keep;
    }
    // Cut: left out, or kept in a shorter form (a block rebuilt with nothing cut, such as a small group's lines, is not).
    const same = (k) => kept[k] === payload[k] || (k in kept && isDeepStrictEqual(kept[k], payload[k]));
    const names = Object.keys(payload).filter((k) => !same(k) && !["readNeeded", "readReason", "readNote"].includes(k));
    // A wake with no read reason of its own whose question or approval was shortened says so (not just "trimmed").
    const shortened = Object.keys(SHORTENED_REASONS).find((k) => k in kept && kept[k] !== payload[k]);
    const own = payload.readNeeded === true && typeof payload.readReason === "string";
    const hints = own ? { readNeeded: true, readReason: payload.readReason } : shortened ? { readNeeded: true, readReason: SHORTENED_REASONS[shortened] } : {};
    return { text: envelope(markedWake({ ...kept, ...hints }, { omitted: names })), names };
  };
  const all = Math.max(threads.length, members.length);
  let last = null;
  for (const level of LEVELS) {
    last = form(level, all);
    if (fits(last.text)) return done(last.text, last.names);
  }
  // Hundreds of carried threads: the most lines that fit (found by halving the range; none at worst, and the bare
  // routing form always fits).
  const bare = LEVELS[LEVELS.length - 1];
  let lo = 0;
  let hi = all - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(form(bare, mid).text)) lo = mid;
    else hi = mid - 1;
  }
  last = form(bare, lo);
  return done(last.text, last.names);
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
    case 403:
      return "OpenBot refused the request (HTTP 403): check the signing secret and the routine";
    case 404:
      return "OpenBot doesn't know this URL (HTTP 404): check the URL, or the routine was deleted";
    case 413:
      return "OpenBot refused the wake as too large (HTTP 413)";
    case 503:
      return "The OpenBot host is offline or busy (HTTP 503): try again when it is running";
    default:
      return deliveryFailedMessage(res);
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
  /** OpenBot deduplicates retries that carry the same `x-openbot-delivery-id`, so retrying an uncertain response is safe. */
  dedupesRetries: true,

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

  /** Safe description, naming the connector (a grokbot entry's, as before, does not): host only, never the path (it names the route), query, or secret. */
  describe(entry) {
    return { connector: "openbot", urlHost: urlHost(entry.url), secretSet: Boolean(entry.secret), eventType: openbotEventType(openbotNotifier.wakeVersions[0]) };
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
