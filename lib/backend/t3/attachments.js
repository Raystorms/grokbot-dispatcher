import { readFileSync } from "node:fs";
import { readServerRuntime } from "./config.js";
import { WS_METHODS } from "./orchestration-constants.js";
import { orchestrationRpc } from "./ws-rpc.js";

/**
 * Attachments the way T3's web app sends them (verified against the T3 0.1.x server and web client):
 *   1. WS `attachments.createUploadUrl` {name, mimeType, sizeBytes[, type: "file"]} -> {attachmentId, relativeUrl}
 *   2. POST the exact bytes to `<baseUrl><relativeUrl>` (Content-Type = mimeType; the signed URL is the auth)
 *   3. The pending attachment rides on `message.dispatch` / `launchThread` as
 *      {type, id: attachmentId, name, mimeType, sizeBytes}; the server claims it for the thread before
 *      anything is dispatched, and rejects the whole command (no turn) if a claim fails.
 * The local checks on the files and their limits are lib/attachment-files.js.
 */
/** What T3 gets on the message: the claimed fields only (no local path). */
export function attachmentRefs(uploaded) {
  return uploaded.map(({ type, id, name, mimeType, sizeBytes }) => ({ type, id, name, mimeType, sizeBytes }));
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
