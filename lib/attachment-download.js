import { lookup as dnsLookup } from "node:dns/promises";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import {
  IMAGE_MIME_TYPES,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_NAME_CHARS,
  MIME_BY_EXTENSION,
  assertAttachmentCount,
  inspectAttachmentPaths,
  mib,
  mimeTypeForFile,
} from "./attachment-files.js";
import { attachmentTempDir } from "./paths.js";

/**
 * `--attach <https:// URL>` on `send` and `launch`: the file is downloaded to a folder of its own under the data
 * dir (attachmentTempDir), attached like a local file (the checks of lib/attachment-files.js run on it), and removed
 * once the message is out (`cleanup`). A local path is used as it is.
 *
 * What it refuses, each with an error naming the address (without its query, which may carry a signed token):
 * a scheme other than https, an address with a user name or password, a host that is on this machine or its network
 * (localhost, private, loopback and link-local addresses, checked on the address the name resolves to and again on
 * every redirect), more than MAX_REDIRECTS redirects, a status other than 200, a download over T3's size limit (10
 * MiB for an image, 50 MiB for any other file; stopped as soon as it is over, not after), one that takes over
 * TIMEOUT_MS, an empty one, and a content type that is not an image or a common file (see `mimeOf`).
 */

export const TIMEOUT_MS = 60_000;
export const MAX_REDIRECTS = 5;
/** A download folder older than this was left by a command that was killed. */
export const STALE_MS = 60 * 60 * 1000;

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]+:\/\//i;

/** Whether an `--attach` value is an address (any scheme: only https is accepted, but http:// must not read as a path). */
export function isAttachmentUrl(raw) {
  return URL_SCHEME_RE.test(String(raw ?? ""));
}

/** An address as it is shown in output and errors: no user name, query or fragment. */
export function displayUrl(url) {
  try {
    const u = url instanceof URL ? url : new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "(invalid address)";
  }
}

function refused(url, why) {
  return new Error(`Cannot attach ${displayUrl(url)}: ${why}`);
}

/** An IPv4 or IPv6 address that is this machine or its own network (not a public one). */
export function isPrivateAddress(address) {
  const ip = String(address).toLowerCase();
  const family = isIP(ip);
  if (family === 4) {
    const [a, b, c] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (family === 6) {
    const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    // ::, ::1, unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8) and an IPv4-mapped hex form.
    return ip === "::" || ip === "::1" || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip) || /^::ffff:/.test(ip);
  }
  return false;
}

/** Throws when the host is, or resolves to, an address on this machine or its network. */
async function assertPublicHost(url, lookup) {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw refused(url, "it is an address on this machine or its network");
    return;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw refused(url, "it is a host on this machine or its network");
  }
  let found;
  try {
    found = await lookup(host, { all: true });
  } catch (e) {
    throw refused(url, `the host could not be found (${e?.code ?? e?.message ?? e})`);
  }
  if (found.some((a) => isPrivateAddress(a.address))) throw refused(url, "its host is an address on this machine or its network");
}

/** The address as a URL, or a readable error for one that is not https, has credentials or is not an address. */
function parseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Cannot attach "${String(raw).split("?")[0]}": it is not a valid address`);
  }
  if (url.protocol !== "https:") throw refused(url, `only https:// addresses can be attached (or a path on this computer), not ${url.protocol}//`);
  if (url.username || url.password) throw refused(url, "an address with a user name or password is not accepted");
  return url;
}

// What a download may be: the types the extension table knows (an image, a text or data file, a PDF, an archive, video,
// audio), other than a web page, which only a .html or .htm address may be (a page is usually an error or a sign-in).
const KNOWN_TYPES = new Set(Object.values(MIME_BY_EXTENSION));
const TEXTISH = (m) => m?.startsWith("text/") || m === "application/json" || m === "application/xml" || m === "application/yaml";
const ALIASES = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "text/xml": "application/xml",
  "text/yaml": "application/yaml",
  "application/x-yaml": "application/yaml",
  "application/javascript": "text/javascript",
  "application/x-javascript": "text/javascript",
  "application/x-zip-compressed": "application/zip",
  "application/x-gzip": "application/gzip",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
};

/**
 * The file's type from its Content-Type and its name's extension, or a readable reason it is refused. A generic type
 * (no type, application/octet-stream, or text/plain on a file whose name says what text it is, as raw file hosts
 * serve .md and .js) takes the extension's type: with an extension the table doesn't know, an octet-stream is refused.
 */
export function mimeOf(contentType, fileName) {
  const ct = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  const byName = MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()];
  if (!ct || ct === "application/octet-stream" || ct === "binary/octet-stream") {
    if (byName) return { mime: byName };
    return { error: `the server did not say what kind of file it is (${ct || "no content type"}) and its name has no known extension, e.g. .png, .pdf, .txt` };
  }
  if (ct === "text/plain" && TEXTISH(byName)) return { mime: byName };
  if (ct === "text/html" || ct === "application/xhtml+xml") {
    return byName === "text/html" ? { mime: "text/html" } : { error: "it is a web page (text/html), not a file: link to the file itself" };
  }
  const mime = ALIASES[ct] ?? ct;
  if (KNOWN_TYPES.has(mime)) return { mime };
  if (ct.startsWith("text/")) return { mime: "text/plain" };
  return { error: `its content type ${ct} is not an image or a common file type (images, text, json, csv, pdf, zip, video, audio)` };
}

/** The extension T3 should see for a type: the first one the table lists. */
function extensionFor(mime) {
  return Object.entries(MIME_BY_EXTENSION).find(([, m]) => m === mime)?.[0] ?? ".txt";
}

/** The file name for the temp file: the address's last segment, safe as a file name, with an extension that says the type. */
function fileNameFor(url, mime) {
  let name = url.pathname.split("/").filter(Boolean).pop() ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {
    /* kept as it is */
  }
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\\/:*?"<>|]/g, "_").replace(/^\.+/, "").trim();
  if (mimeTypeForFile(name) !== mime) name = `${path.basename(name, path.extname(name)) || "download"}${extensionFor(mime)}`;
  if (name.length > MAX_NAME_CHARS) {
    const ext = path.extname(name);
    name = `${name.slice(0, MAX_NAME_CHARS - ext.length)}${ext}`;
  }
  return name;
}

/** The response of `url`, following redirects by hand so each hop is checked like the first address. */
async function fetchFollowing(first, { fetch: fetchImpl, lookup, signal }) {
  let url = first;
  for (let hop = 0; ; hop++) {
    await assertPublicHost(url, lookup);
    const res = await fetchImpl(url.href, { redirect: "manual", signal, headers: { accept: "*/*", "user-agent": "grokbot-dispatcher" } });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel().catch(() => {});
      if (hop >= MAX_REDIRECTS) throw refused(first, `it redirects more than ${MAX_REDIRECTS} times`);
      try {
        url = parseUrl(new URL(res.headers.get("location"), url).href);
      } catch (e) {
        throw refused(first, `it redirects to an address that is not accepted (${String(e.message).replace(/^Cannot attach /, "")})`);
      }
      continue;
    }
    return { res, url };
  }
}

/**
 * Download one address into a new folder under `deps.dir` (default attachmentTempDir()).
 * @returns {Promise<{ path: string, dir: string, source: string }>} the file, its folder (remove it when done) and the
 *   address as shown in output
 */
export async function downloadAttachment(raw, deps = {}) {
  const url = parseUrl(raw);
  const source = displayUrl(url);
  const root = deps.dir ?? attachmentTempDir();
  const signal = AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS);
  const ctx = { fetch: deps.fetch ?? fetch, lookup: deps.lookup ?? dnsLookup, signal };
  let dir = null;
  try {
    const { res, url: finalUrl } = await fetchFollowing(url, ctx);
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw refused(url, `the server answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`);
    }
    const fileName0 = path.basename(decodeURIComponentSafe(finalUrl.pathname));
    const typed = mimeOf(res.headers.get("content-type"), fileName0);
    if (typed.error) {
      await res.body?.cancel().catch(() => {});
      throw refused(url, typed.error);
    }
    const limit = IMAGE_MIME_TYPES.has(typed.mime) ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    const tooBig = () => refused(url, `it is over ${mib(limit)}, the most T3 accepts for ${limit === MAX_IMAGE_BYTES ? "an image" : "a file"}`);
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > limit) {
      await res.body?.cancel().catch(() => {});
      throw tooBig();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > limit) throw tooBig();
      chunks.push(chunk);
    }
    if (size < 1) throw refused(url, "the file is empty, and T3 does not accept empty files");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    dir = mkdtempSync(path.join(root, "dl-"));
    const file = path.join(dir, fileNameFor(finalUrl, typed.mime));
    writeFileSync(file, Buffer.concat(chunks));
    return { path: file, dir, source };
  } catch (e) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw refused(url, `the download took longer than ${Math.round((deps.timeoutMs ?? TIMEOUT_MS) / 1000)} s`);
    if (e?.message?.startsWith("Cannot attach ")) throw e;
    // A network failure: fetch's "fetch failed" has the reason in its cause.
    throw refused(url, `the download failed (${e?.cause?.code ?? e?.cause?.message ?? e?.message ?? e})`);
  }
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Remove download folders left by a command that was killed (best effort: nothing here ever fails a command). */
export function sweepStaleDownloads(dir = attachmentTempDir(), now = Date.now()) {
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith("dl-")) continue;
      const folder = path.join(dir, name);
      try {
        if (now - statSync(folder).mtimeMs > STALE_MS) rmSync(folder, { recursive: true, force: true });
      } catch {
        /* gone, or in use: left */
      }
    }
  } catch {
    /* no folder yet */
  }
}

/**
 * Read-only validation of `--attach` values (used by `--dry-run` and when flag errors already exist):
 * checks count, local files on disk (exists, file, size, image total), and URL syntax/scheme/credentials,
 * without downloading anything or creating temp folders.
 * @returns {{ specs: object[] }}
 */
export function validateAttachmentInputs(rawList, deps = {}) {
  const raw = rawList ?? [];
  assertAttachmentCount(raw);
  const localSpecs = inspectAttachmentPaths(raw.filter((r) => !isAttachmentUrl(r)), deps);
  let localIdx = 0;
  const specs = raw.map((r) => {
    if (!isAttachmentUrl(r)) return localSpecs[localIdx++];
    const url = parseUrl(r);
    const source = displayUrl(url);
    const name = path.basename(decodeURIComponentSafe(url.pathname)) || "download";
    // Remote MIME/type depends on the response Content-Type and final URL after redirects, so leave it unverified here.
    return { path: null, name, type: "url", mimeType: null, sizeBytes: null, source, unverifiedType: true };
  });
  return { specs };
}

/**
 * Every `--attach` value as an attachment: local paths and https:// addresses, in the order given. The local ones are
 * checked first, so a typo fails before anything is downloaded; the addresses are downloaded one after the other and
 * the whole lot checked as one (inspectAttachmentPaths: T3's limits, count and image total). A downloaded file's spec has
 * `source`, the address as shown in output.
 * @returns {Promise<{ specs: object[], cleanup: () => void }>} `cleanup` removes what was downloaded (and may be called
 *   again); on a failure it has been called already.
 */
export async function resolveAttachments(rawList, deps = {}) {
  const raw = rawList ?? [];
  assertAttachmentCount(raw);
  if (!raw.some(isAttachmentUrl)) return { specs: inspectAttachmentPaths(raw, deps), cleanup() {} };
  inspectAttachmentPaths(raw.filter((r) => !isAttachmentUrl(r)), deps);
  for (const r of raw) if (isAttachmentUrl(r)) parseUrl(r);
  sweepStaleDownloads(deps.dir);
  const made = [];
  const cleanup = () => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  };
  try {
    const paths = [];
    const sources = [];
    for (const r of raw) {
      if (isAttachmentUrl(r)) {
        const got = await (deps.download ?? downloadAttachment)(r, deps);
        made.push(got.dir);
        paths.push(got.path);
        sources.push(got.source);
      } else {
        paths.push(r);
        sources.push(null);
      }
    }
    const specs = inspectAttachmentPaths(paths, deps);
    specs.forEach((spec, i) => {
      if (sources[i]) spec.source = sources[i];
    });
    return { specs, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

/**
 * Runs `fn(downloads)` and removes whatever `--attach <https:// URL>` downloaded once it ends, whatever happens. `fn`
 * (or a stage it runs) sets `downloads.cleanup` to what `resolveAttachments` returned.
 */
export async function withDownloads(fn) {
  const downloads = { cleanup() {} };
  try {
    return await fn(downloads);
  } finally {
    downloads.cleanup();
  }
}
