/**
 * `grokbot` connector: POST the wake's payload as JSON to the bot's Grok Bot routine webhook, with the
 * key in one header. Config `{ url, key, header }` (lib/notify-config.js); `type` may be left out.
 * One attempt per call; retries and back-off are the caller's (lib/notify-send.js).
 */
export const DEFAULT_KEY_HEADER = "Authorization";

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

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

export function validateHeaderName(raw) {
  const value = String(raw ?? DEFAULT_KEY_HEADER).trim() || DEFAULT_KEY_HEADER;
  if (!HEADER_NAME_RE.test(value)) throw new Error(`Invalid header name "${value}"`);
  return value;
}

export function validateKey(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("Webhook key is empty");
  if (/[\r\n]/.test(value)) throw new Error("Webhook key must be a single line");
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
export function normalizeKey(raw, header) {
  return stripHeaderPrefix(validateKey(raw), validateHeaderName(header));
}

/** 408, 429 and 5xx are tried again later; every other failing status is final. */
export function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

export const grokbotNotifier = {
  type: "grokbot",
  wakeVersions: [1],

  /** What the setup page and prompt call it and its key. */
  setup: {
    label: "Grok Bot",
    secretLabel: "Webhook key",
    secretPlaceholder: "Authorization: Bearer …",
    savedText: "key set ✓",
    hint: "Paste the Webhook URL and the Authorization header from your bot's routine panel. The key is saved on this computer only and is never shown again.",
  },

  /** Validated `{ url, key, header }`; throws (never with the key in the message) when unusable. */
  normalizeConfig(entry) {
    const header = validateHeaderName(entry.header);
    return { url: validateWebhookUrl(entry.url), key: normalizeKey(entry.key, header), header };
  },

  /** A save's pasted values: the config (the header defaults to `Authorization`), or why not. */
  fromSetup({ url, key, header }) {
    return grokbotNotifier.normalizeConfig({ url, key, header: header || DEFAULT_KEY_HEADER });
  },

  /** Safe description: host only, never the path, query, or key. */
  describe(entry) {
    let host = null;
    try {
      host = new URL(entry.url).host;
    } catch {
      host = null;
    }
    return { urlHost: host, header: entry.header, keySet: Boolean(entry.key) };
  },

  /** The payload, as sent since before versioning: no envelope, no version field. */
  async deliver(wake, entry, deps = {}) {
    const fetchImpl = deps.fetch ?? fetch;
    try {
      const res = await fetchImpl(entry.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", [entry.header]: entry.key },
        body: JSON.stringify(wake.payload),
        signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
      });
      if (res.ok) return { ok: true, status: res.status };
      return { ok: false, retryable: isRetryableStatus(res.status), status: res.status, error: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, retryable: true, error: e?.name === "TimeoutError" ? "timeout" : "network error" };
    }
  },
};
