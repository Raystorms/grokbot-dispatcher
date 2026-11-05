/**
 * The watcher's side of `merge-when-green` (lib/repo/merge-queue.js): about once a minute it moves each queued merge
 * on (advanceMerge) and delivers each finished one's single `merge-result` wake to the bot that queued it, then drops
 * it. A merge that asked for `--restart-watcher` restarts this watcher once its wake is out, through the same detached
 * `watch --restart` the tray's Update uses (the watcher can't stop itself and start its successor). A dry-run watcher
 * never runs it (it would merge for real); only the watcher that owns the pid file does (`canSend`).
 */
import { redactSecrets } from "../redact.js";
import { toWake } from "../wake/format.js";
import { findBotConfig } from "../state/notify-config.js";
import { advanceMerge, readPendingMerges, wakeDelivered, wakeFailed } from "../repo/merge-queue.js";

export const MERGE_PASS_MS = 60_000;

/**
 * @param {{ log: Function, canSend: () => boolean, readConfig: () => object, deliver: Function, restart: () => Promise<number> }} opts
 * @returns {{ pass: () => Promise<void>, start: () => void }}
 */
export function createMergeWatch({ log, canSend, readConfig, deliver, restart, everyMs = MERGE_PASS_MS, later = (ms, fn) => setTimeout(fn, ms) }, deps = {}) {
  let running = null;

  async function one(key) {
    const step = await advanceMerge(key, { ...deps, log });
    if (step?.state !== "wake") return;
    const { entry, payload } = step;
    const target = findBotConfig(readConfig(), entry.bot);
    if (!canSend()) return;
    const res = target ? await deliver(target, toWake(payload)) : { ok: false, permanent: true, error: "the bot has no webhook set (notify.json)" };
    const fields = { bot: entry.bot, pr: entry.pr, repo: entry.repo, outcome: payload.merge.outcome, ...(payload.merge.reason ? { reason: payload.merge.reason } : {}) };
    if (res?.ok) {
      wakeDelivered(entry, deps);
      log("merge-wake-sent", { ...fields, attempts: res.attempts });
    } else {
      const dropped = wakeFailed(entry, { permanent: Boolean(res?.permanent) }, deps);
      log("merge-wake-failed", { ...fields, error: redactSecrets(String(res?.error ?? "delivery failed")), dropped });
      if (!dropped) return;
    }
    if (payload.merge.restartWatcher) {
      log("merge-restart-watcher", fields);
      await restart().catch((e) => log("merge-restart-failed", { error: redactSecrets(e?.message ?? String(e)) }));
    }
  }

  async function pass() {
    if (running) return running;
    running = (async () => {
      let keys;
      try {
        keys = Object.keys(readPendingMerges(deps));
      } catch (e) {
        log("merge-queue-read-failed", { error: redactSecrets(e?.message ?? String(e)) });
        return;
      }
      for (const key of keys) {
        if (!canSend()) return;
        try {
          await one(key);
        } catch (e) {
          log("merge-pass-failed", { key, error: redactSecrets(e?.message ?? String(e)) });
        }
      }
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    pass,
    /** A pass is under way (checking, merging or waking): the auto-update waits for it. */
    busy: () => running !== null,
    /** A pass now, then one every `everyMs` after the last ended. */
    start() {
      const tick = () => pass().finally(() => later(everyMs, tick));
      tick();
    },
  };
}
