import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { expandHome } from "./paths.js";

/**
 * The files given with `--attach`, checked on this machine before anything is sent: each exists, is a
 * file, and fits T3's limits (PROVIDER_SEND_TURN_* in its contracts). Uploading them is the backend's
 * (lib/backend/t3/attachments.js).
 */
export const MAX_ATTACHMENTS = 100;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 80 * 1024 * 1024;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_NAME_CHARS = 255;

/** Images T3 sends to the provider as images; every other file goes as a `file` attachment. */
export const IMAGE_MIME_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);

export const MIME_BY_EXTENSION = {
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

const IMAGE_HEADERS = {
  "image/png": (head) => head.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
  "image/jpeg": (head) => head.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")),
  "image/gif": (head) => /^(GIF87a|GIF89a)$/.test(head.toString("ascii", 0, 6)),
  "image/webp": (head) => head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP",
};

/** Match a supported raster image suffix and its file signature before forwarding an image path. */
export function hasRasterImageHeader(file) {
  const matches = IMAGE_HEADERS[mimeTypeForFile(file)];
  if (!matches) return false;
  // A path can change after a stat. Open without waiting on a pipe and check the opened file too.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return false;
    const head = Buffer.alloc(12);
    return matches(head.subarray(0, readSync(fd, head, 0, head.length, 0)));
  } finally {
    closeSync(fd);
  }
}

/** T3 takes at most MAX_ATTACHMENTS files per message. */
export function assertAttachmentCount(list) {
  if (list.length > MAX_ATTACHMENTS) {
    throw new Error(`Too many attachments (${list.length}): T3 accepts up to ${MAX_ATTACHMENTS} per message.`);
  }
}

export function mib(bytes) {
  return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MiB`;
}

/**
 * Check every `--attach` path locally (exists, is a file, T3's size and count limits) and describe it.
 * Throws a readable error naming the file; nothing has been sent to T3 yet.
 */
export function inspectAttachmentPaths(rawPaths, deps = {}) {
  const stat = deps.statSync ?? statSync;
  assertAttachmentCount(rawPaths);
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

/** What the command prints for the files it attached. */
export function summarizeAttachments(uploaded) {
  // `source`: the https:// address a file was downloaded from, without its query (lib/attachment-download.js).
  return uploaded.map(({ name, type, mimeType, sizeBytes, source }) => ({ name, type, mimeType, sizeBytes, ...(source ? { source } : {}) }));
}
