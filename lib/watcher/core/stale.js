import { stoppedOnPurpose } from "./wake-blocks.js";
import { runOfKey } from "./runs.js";

/** A wake dropped because it went stale (staleReason): recorded with this outcome, which counts as told. */
export const STALE_DROPPED = "dropped-stale";

/**
 * Why a wake about to go out is stale, else null: the thread was stopped or settled by its bot (the thread store's
 * `botStoppedAt` / `botSettledAt`, in `mark`), or archived (the backend's `archivedAt`), at or after the moment the wake
 * is about (its payload's `at`: a run's end, a question's or approval's request, a stall coming due), so the bot has
 * moved on from it (`stopped-after`, `settled-after`, `archived-after`); or the run it is about is one the bot's own
 * stop or settle ended (`stopped-on-purpose`, wake-blocks.js stoppedOnPurpose): its end is what the bot asked for.
 * Such a wake is dropped, never sent (delivery.js). A wake whose moment is unknown is never stale (when in doubt the
 * wake goes out); neither is one the core doesn't plan (`auth-failing`, `merge-result`). Pure.
 * @param {{ key: string, payload: object }} item
 * @param {object | undefined} live the thread as the watcher sees it now
 * @param {{ settledAt?: string, stoppedAt?: string } | undefined} mark the bot's own stop and settle marks
 * @returns {"stopped-after" | "settled-after" | "archived-after" | "stopped-on-purpose" | null}
 */
export function staleReason(item, live, mark) {
  const payload = item?.payload;
  if (!payload || !live) return null;
  const eventMs = Date.parse(payload.at ?? "");
  if (Number.isFinite(eventMs)) {
    const after = (iso) => {
      const ms = Date.parse(iso ?? "");
      return Number.isFinite(ms) && ms >= eventMs;
    };
    if (after(mark?.stoppedAt)) return "stopped-after";
    if (after(mark?.settledAt)) return "settled-after";
    // A CLI session only gone from its CLI shows `archivedAt` as when it went (lib/sessions/session-feed.js): no archive.
    if (after(live.archivedAt) && live.archivedAt !== live.goneAt) return "archived-after";
  }
  if (stoppedOnPurpose(payload, live, mark, runOfKey(item.key)).stoppedOnPurpose) return "stopped-on-purpose";
  return null;
}
