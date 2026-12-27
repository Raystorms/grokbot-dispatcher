/**
 * `grokbot` connector: POST the wake's payload as JSON to the bot's Grok Bot routine webhook, with the
 * key in one header. Config `{ url, key, header }` (lib/state/notify-config.js); `type` may be left out.
 * With `sign: "stripe"` the config is `{ url, secret, header, sign }`: the header then carries a signature of the body
 * made with the routine's sender secret (stripeSignature), and the secret itself is never sent.
 * One attempt per call; retries and back-off are the caller's (lib/notify-send.js).
 */
import { createHmac } from "node:crypto";
import { failureBody } from "./failure-body.js";
import { clockSkewed, deliveryFailedMessage, HTTP_401_SKEW, isRetryableStatus, urlHost, validateWebhookUrl } from "./http.js";

export const DEFAULT_KEY_HEADER = "Authorization";
export const DEFAULT_SIGNATURE_HEADER = "X-Dispatcher-Signature";

/** The signing schemes `sign` may name. */
const SIGN_SCHEMES = ["stripe"];

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export function validateHeaderName(raw, fallback = DEFAULT_KEY_HEADER) {
  const value = String(raw ?? "").trim() || fallback;
  if (!HEADER_NAME_RE.test(value)) throw new Error(`Invalid header name "${value}"`);
  return value;
}

function validateKey(raw, name = "Webhook key") {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error(`${name} is empty`);
  if (/[\r\n]/.test(value)) throw new Error(`${name} must be a single line`);
  return value;
}

/**
 * The routine panel copies the whole header line ("Authorization: Bearer <key>"). When the key starts with
 * "<name>:" and <name> is the header being sent (case-insensitive), drop the name and keep the value.
 */
export function stripHeaderPrefix(key, header) {
  const m = /^([^\s:]+)\s*:\s*(.*)$/.exec(key);
  if (m && m[1].toLowerCase() === header.toLowerCase()) {
    if (!m[2]) throw new Error("Webhook key is empty");
    return m[2];
  }
  return key;
}

/** Validate a pasted key against the header it will be sent in; accepts the bare value or the full header line. */
function normalizeKey(raw, header) {
  return stripHeaderPrefix(validateKey(raw), validateHeaderName(header));
}

/** A sender secret; an Authorization line pasted by habit is refused, as it would sign every wake wrongly. */
function validateSenderSecret(raw) {
  const value = validateKey(raw, "Webhook signing secret");
  if (/^(authorization\s*:|bearer\s)/i.test(value)) throw new Error("That is an Authorization header, not a signing secret: to send a key instead of signing, use --connector grokbot");
  return value;
}

/** The signature header's value for these exact body bytes: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. */
export function stripeSignature(secret, timestamp, body) {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex")}`;
}

/** The headers and fetch options that prove who sent `body`: the key as it is, or a signature of the body. */
function credentials(entry, body, nowMs) {
  if (!entry.sign) return { headers: { [entry.header]: entry.key } };
  const signature = stripeSignature(entry.secret, Math.floor(nowMs / 1000), body);
  // A redirect would hand the signed body to another address: it is an answer, not a path to follow.
  return { headers: { [entry.header]: signature }, redirect: "manual" };
}

export const grokbotNotifier = {
  type: "grokbot",
  wakeVersions: [1],

  /** What the setup page and prompt call it and its key. */
  setup: {
    label: "Grok Bot",
    /** It sends its key in a header the user may name (`--header`). */
    header: true,
    /** What it can sign its requests with instead of sending the key (`--sign`). */
    sign: SIGN_SCHEMES,
    signSecretPrompt: "Webhook signing secret (hidden): ",
    secretLabel: "Webhook key",
    secretPlaceholder: "Authorization: Bearer …",
    savedText: "key set ✓",
    secretPrompt: "Webhook key (Authorization header line or value, hidden): ",
    hint: "Paste the Webhook URL and the Authorization header from your bot's routine panel. The key is saved on this computer only and is never shown again.",
  },

  /**
   * Validated `{ url, key, header }`, or `{ url, secret, header, sign }` for one that signs; throws (never with the key
   * in the message) when unusable. The secret is not under `key`, so nothing that sends a key can send it.
   */
  normalizeConfig(entry) {
    if (entry.sign) {
      if (!SIGN_SCHEMES.includes(entry.sign)) throw new Error("Unknown signing scheme");
      return { url: validateWebhookUrl(entry.url), secret: validateSenderSecret(entry.secret), header: validateHeaderName(entry.header, DEFAULT_SIGNATURE_HEADER), sign: entry.sign };
    }
    const header = validateHeaderName(entry.header);
    return { url: validateWebhookUrl(entry.url), key: normalizeKey(entry.key, header), header };
  },

  /** A save's pasted values (`key` is the signing secret with `sign`): the config, a left-out header the default, or why not. */
  fromSetup({ url, key, header, sign }) {
    return grokbotNotifier.normalizeConfig(sign ? { url, secret: key, header, sign } : { url, key, header });
  },

  /** Safe description: host only, never the path, query, or key. */
  describe(entry) {
    if (entry.sign) return { urlHost: urlHost(entry.url), header: entry.header, sign: entry.sign, secretSet: Boolean(entry.secret) };
    return { urlHost: urlHost(entry.url), header: entry.header, keySet: Boolean(entry.key) };
  },

  /** What a failed setup test says for an answer with a status (a timeout or a network error is the page's to say). */
  failureMessage(res) {
    if (res.status === 401 || res.status === 403) return `The webhook key was rejected (HTTP ${res.status})`;
    return deliveryFailedMessage(res);
  },

  /** The payload, as sent since before versioning: no envelope, no version field. */
  async deliver(wake, entry, deps = {}) {
    const fetchImpl = deps.fetch ?? fetch;
    const nowMs = (deps.now ?? Date.now)();
    try {
      const body = JSON.stringify(wake.payload);
      const { headers, ...options } = credentials(entry, body, nowMs);
      const res = await fetchImpl(entry.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body,
        ...options,
        signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
      });
      if (res.ok) return { ok: true, status: res.status };
      const said = await failureBody(res, { url: entry.url, secret: entry.sign ? entry.secret : entry.key, sent: body });
      if (entry.sign && res.status === 401 && clockSkewed(res, nowMs)) return { ok: false, retryable: true, status: 401, error: HTTP_401_SKEW, ...said };
      return { ok: false, retryable: isRetryableStatus(res.status), status: res.status, error: `HTTP ${res.status}`, ...said };
    } catch (e) {
      return { ok: false, retryable: true, error: e?.name === "TimeoutError" ? "timeout" : "network error" };
    }
  },
};
