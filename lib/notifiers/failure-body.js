/**
 * What a failing answer said, made safe to show: `responseBody` in `notify test` and the watcher's `notify-failed`
 * lines. A server may echo anything of the request, so the bot's secret, the webhook URL's private parts and the
 * wake's own text are taken out before it is cut to one short line.
 */
import { redactSecrets } from "../redact.js";
import { oneLine } from "../text.js";

/** The most of the body that is read (bytes) and shown (characters). */
const READ_BYTES = 8 * 1024;
export const RESPONSE_SNIPPET_MAX = 240;
/** How long the body is waited for: the status is known, so a body that never ends must not hold up the retry. */
const READ_MS = 1000;
/** The shortest run of characters shared with the wake sent that counts as an echo of it. */
const ECHO_MIN = 12;
/** The shortest start of a hidden value taken out where the body was cut off. */
const PREFIX_MIN = 4;
const HIDDEN = "[redacted]";

/** The body's first READ_BYTES as text, or what came before it broke off or READ_MS passed (`cut`); the rest is let go of. */
async function bodyStart(res) {
  const reader = res.body?.getReader?.();
  if (!reader) return { text: "", cut: false };
  const chunks = [];
  let size = 0;
  let cut = true;
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, READ_MS, null)));
  try {
    while (size < READ_BYTES) {
      const read = await Promise.race([reader.read(), late]);
      if (read?.done) cut = false;
      if (!read || read.done) break;
      chunks.push(read.value);
      size += read.value.length;
    }
  } catch {
    // Broke off: what came is still worth showing.
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
  return { text: Buffer.concat(chunks).subarray(0, READ_BYTES).toString("utf8"), cut };
}

const JSON_ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
const HTML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
/** The most times an answer's escapes are undone (an echo of JSON inside JSON has them twice). */
const MAX_DECODES = 5;
/** An escape the end of a cut-off body left unfinished. */
const UNFINISHED_ESCAPE_RE = /(?:\\(?:u[0-9a-f]{0,3})?|%[0-9a-f]?|&[#a-z0-9]{0,7})$/i;

const fromCode = (code, whole) => (code <= 0x10ffff ? String.fromCodePoint(code) : whole);

/** `s` with one level of JSON, percent and HTML escapes undone; what isn't a valid one stays. */
function unescapeOnce(s) {
  return s
    .replace(/\\(?:u([0-9a-f]{4})|(["\\/bfnrt]))/gi, (whole, hex, c) => (hex ? String.fromCharCode(parseInt(hex, 16)) : JSON_ESCAPES[c] ?? (/["\\/]/.test(c) ? c : whole)))
    .replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    })
    .replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (whole, hex, dec, name) => (name ? HTML_ENTITIES[name.toLowerCase()] : fromCode(hex ? parseInt(hex, 16) : Number(dec), whole)));
}

/**
 * `s` on one line with its escapes undone and no control characters. The answer, the values to hide and the wake sent
 * all go through it, so an echo is found however the server wrote it back.
 */
function plain(s) {
  let out = s;
  for (let i = 0; i < MAX_DECODES; i++) {
    const next = unescapeOnce(out);
    if (next === out) break;
    out = next;
  }
  return oneLine(out.replace(/\p{C}/gu, " "), Infinity);
}

/**
 * The parts of a webhook URL that may name or unlock its route: the path and the query (a path of a few characters
 * names nothing, and would match inside other words), each query value, and each path segment that isn't a plain word
 * (`hooks` may well be in an answer's own text).
 */
function privateUrlParts(url) {
  const { pathname, search } = new URL(url);
  const segments = pathname.split("/").filter((s) => s.length >= 6 && /[^a-z-]/.test(s));
  const values = search.slice(1).split("&").map((p) => p.slice(p.indexOf("=") + 1));
  const parts = [...segments, ...values, ...(search ? [search, `${pathname}${search}`] : []), ...(pathname.length >= 6 ? [pathname] : [])];
  return parts.filter((s) => s.length >= 4);
}

/** `text` without the `values`; `cut`: nor a start of one at its end. */
function withoutValues(text, values, cut) {
  // Longest first, so a value never breaks up a longer one it is in.
  const hidden = [...new Set(values)].filter(Boolean).sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of hidden) out = out.replaceAll(value, HIDDEN);
  if (!cut) return out;
  for (const value of hidden) {
    for (let n = value.length - 1; n >= PREFIX_MIN; n--) {
      if (out.endsWith(value.slice(0, n))) return `${out.slice(0, -n)}${HIDDEN}`;
    }
  }
  return out;
}

/** Every run of ECHO_MIN characters in `s`, in order. */
function* runsOf(s) {
  for (let i = 0; i + ECHO_MIN <= s.length; i++) yield s.slice(i, i + ECHO_MIN);
}

/** `text` with every run of ECHO_MIN characters or more that is also in the wake `sent` replaced: a turn's text may be in it. */
function withoutEcho(text, sent) {
  // The answer is short and a wake may be long: only the answer's runs are kept.
  const asked = new Set(runsOf(text));
  if (!asked.size) return text;
  const echoed = new Set();
  for (const run of runsOf(plain(sent.toString()))) if (asked.has(run)) echoed.add(run);
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (!echoed.has(text.slice(i, i + ECHO_MIN))) {
      out += text[i++];
      continue;
    }
    while (echoed.has(text.slice(i, i + ECHO_MIN))) i++;
    i += ECHO_MIN - 1;
    out += "[wake text]";
  }
  return out;
}

/**
 * `{ responseBody }`: one line of at most RESPONSE_SNIPPET_MAX characters, or `{}` when the answer said nothing.
 * `url` and `secret` are the bot's, `sent` the request's body (text or bytes).
 */
export async function failureBody(res, { url, secret, sent }) {
  const { text, cut } = await bodyStart(res);
  const said = plain(cut ? text.replace(UNFINISHED_ESCAPE_RE, "") : text);
  if (!said) return {};
  // The secret without its scheme too: `Bearer <key>` may be echoed as the key alone.
  const values = [secret, secret.replace(/^\S+\s+/, ""), ...privateUrlParts(url)].map(plain);
  // Redacted before it is cut to length: half a secret is not recognized as one.
  const safe = redactSecrets(withoutEcho(withoutValues(said, values, cut), sent));
  return safe ? { responseBody: oneLine(safe, RESPONSE_SNIPPET_MAX).toWellFormed() } : {};
}
