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

/** `s` percent-decoded, or as it is when it isn't validly encoded. */
function decoded(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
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
  return parts.filter((s) => s.length >= 4).flatMap((s) => [s, decoded(s)]);
}

const HTML = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** `s` as a server may write it back: as it is, in JSON (`/` escaped too, as PHP does), percent-encoded, in HTML. */
function writtenForms(s) {
  const json = JSON.stringify(s).slice(1, -1);
  const percent = encodeURIComponent(s.toWellFormed());
  return [s, json, json.replaceAll("/", "\\/"), percent, percent.replace(/%../g, (m) => m.toLowerCase()), s.replace(/[&<>"']/g, (c) => HTML[c])];
}

/** `text` without the `values`, in any of their written forms; `cut`: nor a start of one at its end. */
function withoutValues(text, values, cut) {
  // Longest first, so a value never breaks up a longer one it is in.
  const forms = [...new Set(values.flatMap(writtenForms))].filter(Boolean).sort((a, b) => b.length - a.length);
  let out = text;
  for (const form of forms) out = out.replaceAll(form, HIDDEN);
  if (!cut) return out;
  for (const form of forms) {
    for (let n = form.length - 1; n >= PREFIX_MIN; n--) {
      if (out.endsWith(form.slice(0, n))) return `${out.slice(0, -n)}${HIDDEN}`;
    }
  }
  return out;
}

/** `text` with every run of ECHO_MIN characters or more that is also in `sent` replaced: an echo of the wake, which may hold a turn's text. */
function withoutEcho(text, sent) {
  const known = new Set();
  for (let i = 0; i + ECHO_MIN <= sent.length; i++) known.add(sent.slice(i, i + ECHO_MIN));
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (!known.has(text.slice(i, i + ECHO_MIN))) {
      out += text[i++];
      continue;
    }
    while (known.has(text.slice(i, i + ECHO_MIN))) i++;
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
  if (!text) return {};
  // The secret without its scheme too: `Bearer <key>` may be echoed as the key alone.
  const values = [secret, secret.replace(/^\S+\s+/, ""), ...privateUrlParts(url)];
  const own = withoutEcho(withoutValues(text, values, cut), sent.toString());
  // Redacted before it is cut to length: half a secret is not recognized as one.
  const safe = redactSecrets(oneLine(own.replace(/\p{C}/gu, " "), Infinity));
  return safe ? { responseBody: oneLine(safe, RESPONSE_SNIPPET_MAX).toWellFormed() } : {};
}
