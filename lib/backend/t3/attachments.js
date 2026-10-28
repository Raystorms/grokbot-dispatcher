import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { readServerRuntime } from "./config.js";
import { WS_METHODS } from "./orchestration-constants.js";
import { expandHome } from "../../paths.js";
import { orchestrationRpc } from "./ws-rpc.js";

/**
 * Attachments the way T3's web app sends them (verified against the T3 0.1.x server and web client):
 *   1. WS `attachments.createUploadUrl` {name, mimeType, sizeBytes[, type: "file"]} -> {attachmentId, relativeUrl}
 *   2. POST the exact bytes to `<baseUrl><relativeUrl>` (Content-Type = mimeType; the signed URL is the auth)
 *   3. The pending attachment rides on `message.dispatch` / `launchThread` as
 *      {type, id: attachmentId, name, mimeType, sizeBytes}; the server claims it for the thread before
 *      anything is dispatched, and rejects the whole command (no turn) if a claim fails.
 * Limits are T3's own (PROVIDER_SEND_TURN_* in its contracts).
 */
export const MAX_ATTACHMENTS = 100;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 80 * 1024 * 1024;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_NAME_CHARS = 255;

/** Images T3 sends to the provider as images; every other file goes as a `file` attachment. */
const IMAGE_MIME_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);

const MIME_BY_EXTENSION = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".log": "text/plain",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

export function mimeTypeForFile(fileName) {
  return MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

function mib(bytes) {
  return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MiB`;
}

/**
 * Check every `--attach` path locally (exists, is a file, T3's size and count limits) and describe it.
 * Throws a readable error naming the file; nothing has been sent to T3 yet.
 */
export function inspectAttachmentPaths(rawPaths, deps = {}) {
  const stat = deps.statSync ?? statSync;
  if (rawPaths.length > MAX_ATTACHMENTS) {
    throw new Error(`Too many attachments (${rawPaths.length}): T3 accepts up to ${MAX_ATTACHMENTS} per message.`);
  }
  let imageTotal = 0;
  const specs = rawPaths.map((raw) => {
    const filePath = path.resolve(expandHome(raw));
    let info;
    try {
      info = stat(filePath);
    } catch (e) {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") throw new Error(`Attachment not found: ${raw}`);
      throw new Error(`Cannot read attachment ${raw}: ${e?.message ?? e}`);
    }
    if (!info.isFile()) throw new Error(`Attachment is not a file: ${raw}`);
    const name = path.basename(filePath);
    if (name.length > MAX_NAME_CHARS) {
      throw new Error(`Attachment name is too long (${name.length} characters, T3 allows ${MAX_NAME_CHARS}): ${raw}`);
    }
    if (info.size < 1) throw new Error(`Attachment is empty, and T3 does not accept empty files: ${raw}`);
    const mimeType = mimeTypeForFile(name);
    const type = IMAGE_MIME_TYPES.has(mimeType) ? "image" : "file";
    const limit = type === "image" ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (info.size > limit) {
      throw new Error(
        `Attachment is too big (${mib(info.size)}): T3 accepts ${type === "image" ? "images" : "files"} up to ${mib(limit)}: ${raw}`,
      );
    }
    if (type === "image") imageTotal += info.size;
    return { path: filePath, name, type, mimeType, sizeBytes: info.size };
  });
  if (imageTotal > MAX_TOTAL_IMAGE_BYTES) {
    throw new Error(
      `Images total ${mib(imageTotal)}: T3 accepts up to ${mib(MAX_TOTAL_IMAGE_BYTES)} of images per message. Attach fewer or smaller images.`,
    );
  }
  return specs;
}

/** What T3 gets on the message: the claimed fields only (no local path). */
export function attachmentRefs(uploaded) {
  return uploaded.map(({ type, id, name, mimeType, sizeBytes }) => ({ type, id, name, mimeType, sizeBytes }));
}

/** What the command prints for the files it attached. */
export function summarizeAttachments(uploaded) {
  return uploaded.map(({ name, type, mimeType, sizeBytes }) => ({ name, type, mimeType, sizeBytes }));
}

/** Best effort: drop pending uploads that will never be sent, so they don't sit in T3's folder. */
export async function discardAttachments(token, uploaded, deps = {}) {
  const rpc = deps.rpc ?? orchestrationRpc;
  for (const item of uploaded) {
    try {
      await rpc(token, WS_METHODS.attachmentsDelete, { attachmentId: item.id }, deps);
    } catch {
      /* T3 sweeps stale pending uploads on its own */
    }
  }
}

async function uploadOne(token, spec, deps) {
  const rpc = deps.rpc ?? orchestrationRpc;
  const fetchImpl = deps.fetch ?? fetch;
  const read = deps.readFileSync ?? readFileSync;
  const created = await rpc(
    token,
    WS_METHODS.attachmentsCreateUploadUrl,
    {
      ...(spec.type === "file" ? { type: "file" } : {}),
      name: spec.name,
      mimeType: spec.mimeType,
      sizeBytes: spec.sizeBytes,
    },
    deps,
  );
  // Minted: from here on a failure should drop the pending upload.
  const item = { ...spec, id: created.attachmentId };
  try {
    const bytes = read(spec.path);
    if (bytes.byteLength !== spec.sizeBytes) {
      const err = new Error(`the file changed size while attaching (${spec.sizeBytes} -> ${bytes.byteLength} bytes)`);
      err.local = true;
      throw err;
    }
    const { baseUrl } = deps.serverRuntime ?? readServerRuntime();
    const res = await fetchImpl(new URL(created.relativeUrl, baseUrl).href, {
      method: "POST",
      headers: { "Content-Type": spec.mimeType },
      body: bytes,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
      throw new Error(`upload rejected (${res.status}${detail ? `: ${detail}` : ""})`);
    }
  } catch (e) {
    e.pendingUpload = item;
    throw e;
  }
  return item;
}

/**
 * Upload each file the way T3's web app does. All-or-nothing: if T3 refuses any file, the ones
 * already uploaded are discarded and this throws "Attachment <name> was rejected by T3: ...",
 * so the caller never starts a turn without all its files.
 * @returns the uploaded files, each with the pending attachment `id` T3 minted
 */
export async function uploadAttachments(token, specs, deps = {}) {
  const uploaded = [];
  for (const spec of specs) {
    try {
      uploaded.push(await uploadOne(token, spec, deps));
    } catch (e) {
      if (e?.pendingUpload) uploaded.push(e.pendingUpload);
      await discardAttachments(token, uploaded, deps);
      if (e?.code === "t3-auth") throw e;
      throw new Error(`Attachment ${spec.name} ${e?.local ? "could not be attached" : "was rejected by T3"}: ${e?.message ?? e}`);
    }
  }
  return uploaded;
}
