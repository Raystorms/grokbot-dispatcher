import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { hasRasterImageHeader } from "../attachment-files.js";
import { openWorker } from "../backend/index.js";
import { deliverWake } from "../notify-send.js";
import { redactStrict } from "../redact.js";
import { commandDigest } from "../state/command-keys.js";
import { findBotConfig, readNotifyConfig } from "../state/notify-config.js";
import { takeoverField } from "../state/takeover-store.js";
import { listThreads } from "../state/thread-store.js";
import { readThreadUpdate, withThreadUpdate } from "../state/thread-update-store.js";
import { cutText } from "../text.js";
import { sameThreadId } from "../thread-id-forms.js";
import { findShellThread, isShellThreadSettled } from "../shell-thread.js";
import { isSnoozeHold } from "../thread-snooze.js";
import { toWake } from "../wake/format.js";
import { wakeTitle } from "../wake/payload.js";
import { UPDATE_STATUS, wakeReason } from "../wake/statuses.js";

const MAX_TEXT_CHARS = 8_000;
const MAX_TEXT_BYTES = 24_000;
// Bound the report for every connector, leaving room for the event envelope.
const MAX_PAYLOAD_BYTES = 60 * 1024;

function requireFile(file, label) {
  if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error(`${label} must be an absolute path`);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`${label} does not exist or is not a regular file: ${file}`);
}

function readUpdate(file) {
  requireFile(file, "--file");
  const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (!text.trim()) throw new Error("Update file is empty");
  const lines = text.split(/\r?\n/);
  const updated = /^Updated: (.+)$/.exec(lines[0])?.[1].trim();
  if (!updated) throw new Error("Line 1 of the update file must be Updated: <time>");
  const marker = lines[1]?.trim();
  const heading = lines.findLastIndex((line) => line.trim() === "Images:");
  const imagePaths = heading < 0 ? [] : lines.slice(heading + 1).map((line) => line.trim().replace(/^- /, "")).filter(Boolean);
  for (const [i, image] of imagePaths.entries()) {
    const label = `Image ${i + 1} under Images:`;
    requireFile(image, label);
    if (!hasRasterImageHeader(image)) throw new Error(`${label} must be a PNG, JPEG, GIF or WebP image: ${image}`);
  }
  return {
    digest: commandDigest(updated),
    noChange: marker === "No change",
    update: { file, updated: redactStrict(updated), imagePaths, jobDone: marker === "JOB DONE", ...cutText(redactStrict(text), MAX_TEXT_CHARS, MAX_TEXT_BYTES) },
  };
}

function registeredLead(thread, bot) {
  if (!thread) throw new Error("update requires a T3 thread (run inside it or pass --thread <id>)");
  const candidates = listThreads({ backend: "t3" }).filter((rec) => sameThreadId(rec.threadId, thread));
  const rec = candidates.find((item) => item.threadId === thread) ?? (candidates.length === 1 ? candidates[0] : null);
  if (!rec?.bot) throw new Error("update requires a registered T3 thread with a bot (pass its full id with --thread <id>)");
  if (bot && rec.bot.toLowerCase() !== bot.toLowerCase()) throw new Error("--bot does not own this registered T3 thread");
  return rec;
}

function skipReason(receipt, report) {
  if (receipt.finished) return "job-done";
  if (report.noChange) return "no-change";
  if (receipt.updates?.[report.digest] === "sent") return "duplicate";
  if (receipt.updates?.[report.digest] === "pending") return "delivery-unknown";
  return null;
}

export async function sendThreadUpdate({ file, thread, bot, dryRun }, deps = {}) {
  const report = readUpdate(file);
  const lead = registeredLead(thread, bot);
  const threadId = lead.threadId;
  const base = { ok: true, bot: lead.bot, threadId, ...(dryRun ? { dryRun: true } : {}) };
  const skip = (reason) => ({ ...base, skipped: true, reason });

  async function send(receipt, save) {
    const reason = skipReason(receipt, report);
    if (reason) return skip(reason);
    if (takeoverField(threadId)) return skip("taken-over");
    const worker = (deps.openWorker ?? openWorker)({ name: "t3", bot: lead.bot, dryRun });
    const live = findShellThread(await worker.events.snapshot(), threadId);
    if (!live) throw new Error("T3 did not return the registered thread");
    const now = (deps.now ?? Date.now)();
    if (isSnoozeHold(live, now)) return skip("snoozed");
    if (live.archivedAt != null || isShellThreadSettled(live)) return skip("settled");
    // The user may have taken over while the T3 snapshot was in flight.
    if (takeoverField(threadId)) return skip("taken-over");

    const wake = toWake({
      bot: lead.bot,
      threadId,
      title: wakeTitle(live.title),
      projectId: live.projectId ?? null,
      status: UPDATE_STATUS,
      reason: wakeReason(UPDATE_STATUS),
      at: new Date(now).toISOString(),
      update: report.update,
    });
    if (Buffer.byteLength(JSON.stringify(wake.payload)) > MAX_PAYLOAD_BYTES) {
      throw new Error("Update wake is too large. Shorten the timestamp or image path list.");
    }
    if (dryRun) return { ...base, payload: wake.payload };

    const target = findBotConfig(readNotifyConfig(), lead.bot);
    if (!target) throw new Error("No notifier is configured for this thread's bot");
    // Reserve before the POST so interruption after delivery cannot replay the same timestamp.
    const updates = { ...receipt.updates, [report.digest]: "pending" };
    save({ ...receipt, updates });
    const result = await deliverWake(target, wake, { fetch: deps.fetch, atMostOnce: true, retryDelaysMs: [], deliveryScope: report.digest });
    if (!result.ok) {
      const uncertain = result.uncertain || result.status === 408 || result.status >= 500;
      if (!uncertain) save(receipt);
      throw new Error(`Update wake failed: ${result.error}${uncertain ? " (delivery unknown; this timestamp will not be retried)" : ""}`);
    }
    updates[report.digest] = "sent";
    save(report.update.jobDone ? { finished: true } : { updates });
    return { ...base, sent: true, jobDone: report.update.jobDone };
  }

  return dryRun ? send(readThreadUpdate(threadId)) : withThreadUpdate(threadId, send);
}
