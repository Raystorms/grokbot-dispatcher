// Settle, Reactivate, Take over and Hand back: one code path for the CLI and the setup page (lib/sessions/thread-actions.js),
// and settling ends a takeover. The bug this guards: a settled thread still showed "Taken Over" (its takeover.json entry
// outlived the settle, and the status put a takeover first), fixed at the cause and for the stale entries already there
// (the store's `settled-takeovers` migration).
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CAPABILITIES, openWorker, registerBackend } from "../lib/backend/index.js";
import { rpcFailureError } from "../lib/backend/t3/ws-rpc.js";
import { codexBackend } from "../lib/backend/codex/backend.js";
import { wantedSessions } from "../lib/backend/codex/live.js";
import { run as runSettle } from "../lib/cli/commands/settle.js";
import { run as runTakeover } from "../lib/cli/commands/takeover.js";
import { run as runDoctor } from "../lib/cli/commands/doctor.js";
import { createSetupActions } from "../lib/setup-ui/actions.js";
import { liveFields } from "../lib/sessions/overview.js";
import { findSession, recordSession } from "../lib/state/session-registry.js";
import { readTakeovers, updateTakeover } from "../lib/state/takeover-store.js";
import { ARCHIVED_NOTE, DELETED_NOTE, getThread, markSettledByBot, settledSection, settleThreads, storeSummary, trackedThreads, unsettleThreads, upsertThread } from "../lib/state/thread-store.js";
import { clearSettledTakeovers, ensureThreadStore, SETTLED_TAKEOVERS_MIGRATION } from "../lib/state/thread-store-migrate.js";
import { organizeThread } from "../lib/sessions/thread-actions.js";
import { settledWriter } from "../lib/watcher/lane.js";
import { takeoverStatePath } from "../lib/paths.js";
import { BOT_ID, OTHER_BOT_ID, codexUuid } from "./fixtures.js";
import { archiveAwareHandlers, startFakeDaemon } from "./helpers/fake-codex-daemon.js";
import { withHome } from "./cli-env.js";

const NAME = "organizer";
const T0 = "2026-10-20T08:00:00.000Z";
const newHome = () => {
  const home = mkdtempSync(path.join(tmpdir(), "gd-thread-actions-"));
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  return home;
};

/** What T3 answers for a thread it has archived: the real error the T3 client builds from the rejection. */
const archivedRejection = (m, id, what = "is archived") =>
  rpcFailureError("orchestration.dispatchCommand", { cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", message: `Thread ${id} ${what}.` } }] }, { type: `thread.${m}`, threadId: id });

/** A backend that settles and unsettles (one call each, recorded) and takes `org_…` ids for its own. */
function organizer() {
  const calls = [];
  /** `org_arch…` threads unarchived since the last seed (T3 then takes the rest of the calls for them). */
  const unarchived = new Set();
  const backend = { name: NAME, connect: async () => ({}) };
  backend.threads = Object.fromEntries(CAPABILITIES.threads.map((m) => [m, async () => null]));
  backend.threads.owns = (_s, id) => String(id).startsWith("org_");
  backend.threads.resolveId = async (_s, raw) => raw;
  backend.organize = Object.fromEntries(
    CAPABILITIES.organize.map((m) => [
      m,
      async (_s, id) => {
        calls.push([m, id]);
        if (id === "org_refused") throw Object.assign(new Error("the backend said no"), { code: "unsupported-capability" });
        if (id === "org_down") throw new Error("T3 could not be reached");
        // T3's settle past an approval whose provider session is gone, refused (lib/backend/t3/settle-orphaned.js).
        if (id === "org_orphan") throw Object.assign(new Error(`Thread ${id} can't be settled: it is waiting on a request (rq_1) whose provider session is gone. Archive it instead: grokbot-dispatcher archive --bot <id> --thread ${id}`), { code: "provider-session-gone" });
        if (id.startsWith("org_gone")) throw Object.assign(new Error(`T3 rejected thread.${m}: OrchestrationV2DispatchCommandError: Thread ${id} is deleted.`), { code: "thread-gone" });
        // An archived thread: T3 refuses everything but the unarchive.
        if (id.startsWith("org_arch") && m !== "unarchive" && !unarchived.has(id)) throw archivedRejection(m, id, m === "archive" ? "is already archived" : "is archived");
        if (m === "unarchive") unarchived.add(id);
        return m === "settle" || m === "unsettle" ? { settled: m === "settle" } : {};
      },
    ]),
  );
  return { backend, calls, unarchived };
}

const held = (bot) => ({ bot, state: "taken-over", since: T0, at: T0 });
const parsed = (bot, thread, flags = {}) => ({ values: { bot, thread }, flags, positional: [], lists: {} });

describe("settle / unsettle / takeover / handback: the CLI's and the setup page's one code path", () => {
  const org = organizer();
  let unregister;
  before(() => (unregister = registerBackend(org.backend)));
  after(() => unregister());

  function seed() {
    org.unarchived.clear();
    for (const [id, bot] of [["org_archx", OTHER_BOT_ID], ["org_1", BOT_ID], ["org_2", BOT_ID], ["org_3", BOT_ID], ["org_refused", BOT_ID], ["org_down", BOT_ID], ["org_gone1", BOT_ID], ["org_gone2", BOT_ID], ["org_gone3", BOT_ID], ["org_arch1", BOT_ID], ["org_arch2", BOT_ID], ["org_arch3", BOT_ID], ["org_other", OTHER_BOT_ID]]) {
      upsertThread({ bot, threadId: id, backend: NAME, title: `CoreBot · ${id}`, createdAt: T0 });
    }
  }

  it("a settle the provider-session-gone error stops: its code, the archive hint with the bot's own id, the thread still active", async () => {
    await withHome(newHome(), async () => {
      upsertThread({ bot: BOT_ID, threadId: "org_orphan", backend: NAME, title: "CoreBot · org_orphan", createdAt: T0 });
      await assert.rejects(runSettle(parsed(BOT_ID, "org_orphan"), "settle"), (e) => {
        assert.equal(e.code, "provider-session-gone");
        assert.match(e.message, new RegExp(`archive --bot ${BOT_ID} --thread org_orphan`));
        return true;
      });
      assert.equal(getThread("org_orphan").state, "active");
    });
  });

  it("settle from the CLI: one backend call; the takeover stands until the watcher moves the thread (a final wake owed stays held)", async () => {
    org.calls.length = 0;
    await withHome(newHome(), async () => {
      seed();
      updateTakeover("org_1", () => held(BOT_ID));
      updateTakeover("org_2", () => held(BOT_ID));
      const out = await runSettle(parsed(BOT_ID, "org_1"), "settle");
      assert.deepEqual(out, { ok: true, threadId: "org_1", action: "settle", settled: true });
      assert.deepEqual(org.calls, [["settle", "org_1"]]);
      // Dropped only once the watcher moves it to Settled (settledWriter, below): until then a final wake still owed
      // for a turn that ended across a restart is held as the user's (finals.js records it "paused").
      assert.equal(readTakeovers().threads.org_1.state, "taken-over");
      // Unsettle: the same command, the other way; no takeover to end.
      assert.deepEqual(await runSettle(parsed(BOT_ID, "org_1"), "unsettle"), { ok: true, threadId: "org_1", action: "unsettle", settled: false });
      await assert.rejects(runSettle(parsed(BOT_ID, "org_other"), "settle"), /not one of this bot's threads/);
      assert.equal((await runSettle(parsed(BOT_ID, "org_other", { "any-thread": true }), "settle")).ok, true);
    });
  });

  it("unsettle and unarchive of a Settled thread mark it reopened by the bot, so the watcher tracks it again", async () => {
    await withHome(newHome(), async () => {
      seed();
      settleThreads([{ threadId: "org_2", settledAt: T0 }, { threadId: "org_3", settledAt: T0 }]);
      await runSettle(parsed(BOT_ID, "org_2"), "unsettle");
      await runSettle(parsed(BOT_ID, "org_3"), "unarchive");
      for (const id of ["org_2", "org_3"]) assert.ok(getThread(id).reopenedAt, `${id} marked`);
      // A reopen that failed leaves no mark a later user reopen would count (Codex review).
      settleThreads([{ threadId: "org_down", settledAt: T0 }, { threadId: "org_archx", settledAt: T0 }]);
      await assert.rejects(runSettle(parsed(BOT_ID, "org_down"), "unsettle"));
      await assert.rejects(runSettle(parsed(BOT_ID, "org_archx", { "any-thread": true }), "unsettle"), (e) => e.code === "thread-archived");
      for (const id of ["org_down", "org_archx"]) assert.equal(getThread(id).reopenedAt, undefined, `${id} unmarked`);
      // settle marks nothing.
      settleThreads([{ threadId: "org_1", settledAt: T0 }]);
      await runSettle(parsed(BOT_ID, "org_1"), "settle");
      assert.equal(getThread("org_1").reopenedAt, undefined);
    });
  });

  it("the bot's own settle (the command) marks the thread settled by the bot; the page's and a merge's don't; unsettle clears it", async () => {
    await withHome(newHome(), async () => {
      seed();
      await runSettle(parsed(BOT_ID, "org_1"), "settle");
      const mark = trackedThreads().find((t) => t.threadId === "org_1")?.botSettledAt;
      assert.ok(Number.isFinite(Date.parse(mark ?? "")), "the watcher's list carries it (finals.js: no final wake for an end the bot had)");
      await runSettle(parsed(BOT_ID, "org_1"), "unsettle");
      assert.equal(getThread("org_1").botSettledAt, undefined);
      // Marked before the settle goes out (a watcher may see the settle first); a settle that fails leaves no mark.
      await assert.rejects(runSettle(parsed(BOT_ID, "org_down"), "settle"));
      assert.equal(getThread("org_down").botSettledAt, undefined);
      // A failed settle takes back only its own mark: one an earlier settle left stays.
      markSettledByBot("org_down", {}, "2026-10-20T09:00:00.000Z");
      await assert.rejects(runSettle(parsed(BOT_ID, "org_down"), "settle"));
      assert.equal(getThread("org_down").botSettledAt, "2026-10-20T09:00:00.000Z");
      // Another bot's settle (--any-thread) is no word from the thread's own bot.
      await runSettle(parsed(OTHER_BOT_ID, "org_2", { "any-thread": true }), "settle");
      assert.equal(getThread("org_2").botSettledAt, undefined);
      // The user's Settle on the setup page is not the bot's word: its final wake still goes out.
      const actions = createSetupActions({}, { ensureWatcher: () => {}, readLiveThreads: async () => new Map() });
      await actions.threadAction({ action: "settle", threadIds: ["org_2"] });
      assert.equal(getThread("org_2").botSettledAt, undefined);
      // Nor is a settle on the bot's behalf (merge).
      await organizeThread({ bot: BOT_ID, thread: "org_3", action: "settle", auto: true });
      assert.equal(getThread("org_3").botSettledAt, undefined);
    });
  });

  it("the page's Settle and Reactivate run the same, for each thread's own bot, and say per thread what failed", async () => {
    org.calls.length = 0;
    await withHome(newHome(), async () => {
      seed();
      updateTakeover("org_2", () => held(BOT_ID));
      let watcherStarts = 0;
      const actions = createSetupActions({}, { ensureWatcher: () => watcherStarts++, readLiveThreads: async () => new Map() });
      const out = await actions.threadAction({ action: "settle", threadIds: ["org_1", "org_2", "org_other", "org_refused", "nope", "org_1"] });
      assert.deepEqual(out.results, [
        { threadId: "org_1", ok: true },
        { threadId: "org_2", ok: true },
        { threadId: "org_other", ok: true },
        { threadId: "org_refused", ok: false, error: "the backend said no", code: "unsupported-capability" },
        { threadId: "nope", ok: false, error: "Not a thread the thread store has" },
      ]);
      assert.deepEqual([out.done, out.failed], [3, 2]);
      assert.deepEqual(org.calls.map(([m, id]) => `${m} ${id}`).sort(), ["settle org_1", "settle org_2", "settle org_other", "settle org_refused"], "each once, a repeated id too");
      assert.equal(readTakeovers().threads.org_2.state, "taken-over", "the page's settle leaves the takeover to the watcher, as the CLI's does");
      assert.equal(watcherStarts, 1, "the watcher is started (it moves the thread to Settled), as the CLI starts it");

      const back = await actions.threadAction({ action: "unsettle", threadIds: ["org_1"] });
      assert.deepEqual(back.results, [{ threadId: "org_1", ok: true }]);
      assert.deepEqual(org.calls.at(-1), ["unsettle", "org_1"]);
      await assert.rejects(actions.threadAction({ action: "delete", threadIds: ["org_1"] }), /settle, unsettle, takeover, handback/);
      await assert.rejects(actions.threadAction({ action: "settle", threadIds: [] }), /No threads given/);
      await assert.rejects(actions.threadAction({ action: "settle", threadIds: Array.from({ length: 201 }, (_, i) => `org_${i}`) }), /At most 200/);
    });
  });

  it("a thread the backend says is deleted is settled in the store at once, noted, its takeover ended, and its CLI settle succeeds", async () => {
    await withHome(newHome(), async () => {
      seed();
      updateTakeover("org_gone1", () => held(BOT_ID));
      const out = await runSettle(parsed(BOT_ID, "org_gone1"), "settle");
      assert.deepEqual(out, { ok: true, threadId: "org_gone1", action: "settle", settled: true, alreadyDeleted: true });
      const rec = getThread("org_gone1");
      assert.deepEqual([rec.state, rec.settledNote], ["settled", DELETED_NOTE]);
      assert.ok(rec.settledAt);
      assert.equal(readTakeovers().threads.org_gone1, undefined, "nothing is left for the watcher to move, so the takeover ends now");
      assert.equal(getThread("org_1").state, "active", "no other thread moved");
      // archive is the same; settling it again changes nothing.
      assert.equal((await runSettle(parsed(BOT_ID, "org_gone2"), "archive")).alreadyDeleted, true);
      assert.equal(getThread("org_gone2").state, "settled");
      assert.equal((await runSettle(parsed(BOT_ID, "org_gone1"), "settle")).alreadyDeleted, true);
      // A deleted thread can't be reactivated: that still fails (the code says why), and it stays settled.
      await assert.rejects(runSettle(parsed(BOT_ID, "org_gone1"), "unsettle"), (e) => e.code === "thread-gone" && /is deleted/.test(e.message));
      await assert.rejects(runSettle(parsed(BOT_ID, "org_gone1"), "unarchive"), (e) => e.code === "thread-gone");
      assert.equal(getThread("org_gone1").state, "settled");
      // Real failures stay failures, and leave the thread where it was.
      await assert.rejects(runSettle(parsed(BOT_ID, "org_down"), "settle"), /could not be reached/);
      await assert.rejects(runSettle(parsed(BOT_ID, "org_refused"), "settle"), /said no/);
      assert.deepEqual([getThread("org_down").state, getThread("org_refused").state], ["active", "active"]);
      // Reactivating through the store (as the watcher does) drops the note.
      unsettleThreads(["org_gone1"]);
      assert.equal(getThread("org_gone1").settledNote, undefined);
    });
  });

  it("the page's bulk Settle goes through every thread: the settled, the already deleted and each failure are told apart, and the lists move", async () => {
    org.calls.length = 0;
    await withHome(newHome(), async () => {
      seed();
      let watcherStarts = 0;
      const actions = createSetupActions({}, { ensureWatcher: () => watcherStarts++, readLiveThreads: async () => new Map() });
      const ids = ["org_gone1", "org_1", "org_gone2", "org_down", "org_2", "org_refused", "org_gone3"];
      const out = await actions.threadAction({ action: "settle", threadIds: ids });
      assert.deepEqual(out.results, [
        { threadId: "org_gone1", ok: true, alreadyDeleted: true },
        { threadId: "org_1", ok: true },
        { threadId: "org_gone2", ok: true, alreadyDeleted: true },
        { threadId: "org_down", ok: false, error: "T3 could not be reached" },
        { threadId: "org_2", ok: true },
        { threadId: "org_refused", ok: false, error: "the backend said no", code: "unsupported-capability" },
        { threadId: "org_gone3", ok: true, alreadyDeleted: true },
      ]);
      assert.deepEqual([out.done, out.alreadyDeleted, out.failed], [5, 3, 2]);
      assert.equal(org.calls.length, ids.length, "every thread was tried, none skipped after a failure");
      assert.equal(watcherStarts, 1);
      const rows = Object.fromEntries((await actions.listThreads({})).threads.map((r) => [r.threadId, r]));
      assert.deepEqual(["org_gone1", "org_gone2", "org_gone3"].map((id) => [rows[id].state, rows[id].note]), Array(3).fill(["settled", DELETED_NOTE]));
      assert.deepEqual(["org_1", "org_2", "org_down", "org_refused"].map((id) => [rows[id].state, rows[id].note]), Array(4).fill(["active", null]), "moved by the watcher, not now");
      const settledTab = await actions.listThreads({ state: "settled" });
      assert.deepEqual(settledTab.threads.map((r) => r.threadId).sort(), ["org_gone1", "org_gone2", "org_gone3"]);
      assert.equal(settledTab.counts.settled, 3);
    });
  });

  it("a selection of only deleted threads settles them all (the case that used to fail as a whole)", async () => {
    await withHome(newHome(), async () => {
      seed();
      let watcherStarts = 0;
      const actions = createSetupActions({}, { ensureWatcher: () => watcherStarts++, readLiveThreads: async () => new Map() });
      const out = await actions.threadAction({ action: "settle", threadIds: ["org_gone1", "org_gone2", "org_gone3"] });
      assert.deepEqual([out.done, out.alreadyDeleted, out.failed], [3, 3, 0]);
      assert.deepEqual(["org_gone1", "org_gone2", "org_gone3"].map((id) => getThread(id).state), ["settled", "settled", "settled"]);
      assert.equal(watcherStarts, 0, "nothing for the watcher to move");
      // Reactivate says why for each, and does not stop at the first.
      const back = await actions.threadAction({ action: "unsettle", threadIds: ["org_gone1", "org_gone2"] });
      assert.deepEqual([back.done, back.failed], [0, 2]);
      assert.deepEqual(back.results.map((r) => r.code), ["thread-gone", "thread-gone"]);
    });
  });

  it("a thread T3 says is archived is settled in the store at once, noted, its takeover ended and nothing unarchived: settle and archive succeed, unsettle says to unarchive first", async () => {
    org.calls.length = 0;
    await withHome(newHome(), async () => {
      seed();
      updateTakeover("org_arch1", () => held(BOT_ID));
      const out = await runSettle(parsed(BOT_ID, "org_arch1"), "settle");
      assert.deepEqual(out, { ok: true, threadId: "org_arch1", action: "settle", settled: true, alreadyArchived: true });
      const rec = getThread("org_arch1");
      assert.deepEqual([rec.state, rec.settledNote], ["settled", ARCHIVED_NOTE]);
      assert.ok(rec.settledAt);
      assert.equal(readTakeovers().threads.org_arch1, undefined, "nothing is left for the watcher to move, so the takeover ends now");
      assert.equal(getThread("org_1").state, "active", "no other thread moved");
      // archive of an already archived thread (T3 may say "already archived") succeeds the same way; settling again changes nothing.
      assert.deepEqual(await runSettle(parsed(BOT_ID, "org_arch2"), "archive"), { ok: true, threadId: "org_arch2", action: "archive", settled: true, alreadyArchived: true });
      assert.equal(getThread("org_arch2").state, "settled");
      assert.equal((await runSettle(parsed(BOT_ID, "org_arch1"), "settle")).alreadyArchived, true);
      assert.ok(!org.calls.some(([m]) => m === "unarchive"), "nothing was unarchived");
      // Reactivating another bot's archived thread (--any-thread) fails, and says what to do; nothing is unarchived.
      await assert.rejects(
        runSettle(parsed(BOT_ID, "org_archx", { "any-thread": true }), "unsettle"),
        (e) => e.code === "thread-archived" && /is archived/.test(e.message) && e.message.includes(`unarchive it first: grokbot-dispatcher unarchive --bot ${BOT_ID} --thread org_archx`),
      );
      assert.ok(!org.calls.some(([m]) => m === "unarchive"), "nothing was unarchived");
      // The bot's own archived thread: unarchived, then unsettled, in the one call, and marked reopened for the watcher.
      org.calls.length = 0;
      assert.deepEqual(await runSettle(parsed(BOT_ID, "org_arch1"), "unsettle"), { ok: true, threadId: "org_arch1", action: "unsettle", unarchived: true, settled: false });
      assert.deepEqual(org.calls, [["unsettle", "org_arch1"], ["unarchive", "org_arch1"], ["unsettle", "org_arch1"]]);
      assert.ok(getThread("org_arch1").reopenedAt, "the watcher tracks it again");
      // unarchive itself still works.
      assert.equal((await runSettle(parsed(BOT_ID, "org_arch2"), "unarchive")).ok, true);
      // A failure that is not an archive still fails, and leaves the thread where it was.
      await assert.rejects(runSettle(parsed(BOT_ID, "org_down"), "settle"), /could not be reached/);
      assert.equal(getThread("org_down").state, "active");
    });
  });

  it("the page's bulk Settle counts the settled, the already deleted, the already archived and each failure apart, and the lists move", async () => {
    org.calls.length = 0;
    await withHome(newHome(), async () => {
      seed();
      let watcherStarts = 0;
      const actions = createSetupActions({}, { ensureWatcher: () => watcherStarts++, readLiveThreads: async () => new Map() });
      const out = await actions.threadAction({ action: "settle", threadIds: ["org_arch1", "org_gone1", "org_1", "org_arch2", "org_down", "org_arch3"] });
      assert.deepEqual(out.results, [
        { threadId: "org_arch1", ok: true, alreadyArchived: true },
        { threadId: "org_gone1", ok: true, alreadyDeleted: true },
        { threadId: "org_1", ok: true },
        { threadId: "org_arch2", ok: true, alreadyArchived: true },
        { threadId: "org_down", ok: false, error: "T3 could not be reached" },
        { threadId: "org_arch3", ok: true, alreadyArchived: true },
      ]);
      assert.deepEqual([out.done, out.alreadyDeleted, out.alreadyArchived, out.failed], [5, 1, 3, 1]);
      assert.equal(watcherStarts, 1, "org_1 is the watcher's to move");
      const rows = Object.fromEntries((await actions.listThreads({})).threads.map((r) => [r.threadId, r]));
      assert.deepEqual(["org_arch1", "org_arch2", "org_arch3"].map((id) => [rows[id].state, rows[id].note]), Array(3).fill(["settled", ARCHIVED_NOTE]));
      assert.deepEqual([rows.org_gone1.state, rows.org_gone1.note], ["settled", DELETED_NOTE]);
      assert.deepEqual([rows.org_1.state, rows.org_down.state], ["active", "active"]);
      // Only archived ones: they are all done in the store, the watcher has nothing to move.
      watcherStarts = 0;
      const only = await actions.threadAction({ action: "settle", threadIds: ["org_arch1", "org_arch2"] });
      assert.deepEqual([only.done, only.alreadyArchived, only.failed, watcherStarts], [2, 2, 0, 0]);
      // Reactivate unarchives and unsettles each (the bot's own threads), the same as the unsettle command.
      const back = await actions.threadAction({ action: "unsettle", threadIds: ["org_arch1", "org_arch2"] });
      assert.deepEqual([back.done, back.failed], [2, 0]);
      assert.deepEqual(org.calls.filter(([m]) => m === "unarchive").map(([, id]) => id).sort(), ["org_arch1", "org_arch2"]);
    });
  });

  it("a bot's own page acts on that bot's threads only", async () => {
    org.calls.length = 0;
    await withHome(newHome(), async () => {
      seed();
      const actions = createSetupActions({ bot: OTHER_BOT_ID }, { ensureWatcher: () => {}, readLiveThreads: async () => new Map() });
      const out = await actions.threadAction({ action: "settle", threadIds: ["org_1", "org_other"] });
      assert.deepEqual(out.results.map((r) => [r.threadId, r.ok]), [["org_1", false], ["org_other", true]]);
      assert.deepEqual(org.calls, [["settle", "org_other"]]);
    });
  });

  it("the page's Take over and Hand back write what the CLI's takeover and handback write", async () => {
    await withHome(newHome(), async () => {
      seed();
      const actions = createSetupActions({}, { ensureWatcher: () => {}, readLiveThreads: async () => new Map() });
      await actions.threadAction({ action: "takeover", threadIds: ["org_1"] });
      const cli = await runTakeover(parsed(BOT_ID, "org_2"), "takeover");
      const page = readTakeovers().threads.org_1;
      assert.deepEqual(Object.keys(page).sort(), Object.keys(cli.takeover).sort());
      assert.deepEqual([page.bot, page.state], [BOT_ID, "taken-over"]);
      await actions.threadAction({ action: "handback", threadIds: ["org_1"] });
      assert.deepEqual([readTakeovers().threads.org_1.bot, readTakeovers().threads.org_1.state], [BOT_ID, "handed-back"]);
    });
  });

  it("the page's rows: a Settled one with a takeover left over is never taken over; an Active one shows who has it", async () => {
    await withHome(newHome(), async () => {
      seed();
      settleThreads([{ threadId: "org_3" }]);
      // Written by an older version: the takeover outlived the settle.
      updateTakeover("org_3", () => held(BOT_ID));
      updateTakeover("org_1", () => ({ ...held(BOT_ID), state: "paused" }));
      const live = new Map([
        ["org_1", { id: "org_1", status: "completed" }],
        ["org_2", { id: "org_2", status: "completed", settledAt: T0 }],
        ["org_3", { id: "org_3", status: "completed", settledAt: T0 }],
      ]);
      const actions = createSetupActions({}, { readLiveThreads: async () => new Map([[NAME, { live, open: null, warnings: [] }]]) });
      const rows = Object.fromEntries((await actions.listThreads({})).threads.map((r) => [r.threadId, r]));
      assert.deepEqual([rows.org_3.state, rows.org_3.status, rows.org_3.takeover], ["settled", "idle", null]);
      assert.deepEqual([rows.org_1.status, rows.org_1.takeover], ["taken-over", "paused"]);
      assert.equal(rows.org_2.pending, "settling", "settled in the backend, not moved by the watcher yet");
      assert.equal(rows.org_1.pending, null);
      assert.equal(rows.org_1.canSettle, true);
      // The same rule for `sessions` (liveFields is the one both read).
      assert.equal(liveFields({ threadId: "x", state: "settled" }, null, held(BOT_ID)).status, "unknown");
      assert.equal(liveFields({ threadId: "x", state: "active" }, null, held(BOT_ID)).status, "taken-over");
    });
  });
});

describe("a thread the watcher moves to Settled loses its takeover", () => {
  it("settled with `settle` or in the backend's own app: the lane's writer drops the entry once the move is written", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-thread-actions-lane-"));
    const store = { dir };
    upsertThread({ bot: BOT_ID, threadId: "th_1", backend: "t3", createdAt: T0 }, store);
    upsertThread({ bot: BOT_ID, threadId: "th_2", backend: "t3", createdAt: T0 }, store);
    const takeoverFile = path.join(dir, "takeover.json");
    updateTakeover("th_1", () => held(BOT_ID), { takeoverFile });
    updateTakeover("th_2", () => held(BOT_ID), { takeoverFile });
    const section = settledSection("t3", store);
    const write = settledWriter(section, { backend: "t3", store });
    section.threads.th_1 = { bot: BOT_ID, settledAt: T0 };
    assert.equal(write(), true);
    assert.equal(getThread("th_1", store).state, "settled");
    assert.deepEqual(Object.keys(readTakeovers({ takeoverFile }).threads), ["th_2"]);
  });

  it("a dry run's writer keeps its moves in memory and drops nothing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-thread-actions-dry-"));
    const dropped = [];
    const section = { threads: {} };
    const write = settledWriter(section, { backend: "t3", store: { dir }, writesStore: false, dropTakeovers: (ids) => dropped.push(...ids) });
    section.threads.th_1 = { bot: BOT_ID, settledAt: T0 };
    assert.equal(write(), true);
    assert.deepEqual(dropped, []);
  });
});

describe("the store's settled-takeovers migration (the takeovers older versions left on settled threads)", () => {
  function storeWithStale() {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-thread-actions-migrate-"));
    const deps = { dir };
    for (const id of ["th_active", "th_settled", "th_settled_2"]) upsertThread({ bot: BOT_ID, threadId: id, backend: "t3", createdAt: T0 }, deps);
    settleThreads([{ threadId: "th_settled" }, { threadId: "th_settled_2" }], deps);
    const takeoverFile = path.join(dir, "takeover.json");
    writeFileSync(takeoverFile, JSON.stringify({ threads: { th_active: held(BOT_ID), th_settled: held(BOT_ID), th_settled_2: { bot: BOT_ID, state: "handed-back", at: T0 } } }));
    return { dir, deps, takeoverFile, before: readFileSync(takeoverFile, "utf8") };
  }

  it("drops the settled threads' entries only, after a byte-for-byte backup, and records itself so it runs once", () => {
    const { dir, deps, takeoverFile, before } = storeWithStale();
    const result = clearSettledTakeovers(deps);
    assert.equal(result.name, SETTLED_TAKEOVERS_MIGRATION);
    assert.equal(result.cleared, 2);
    assert.deepEqual(Object.keys(readTakeovers({ takeoverFile }).threads), ["th_active"], "an Active thread's takeover stands");
    assert.ok(result.backup.startsWith(path.join(dir, "migrate-backup")) && result.backup.endsWith("-settled-takeovers"));
    assert.deepEqual(readdirSync(result.backup), ["takeover.json"]);
    assert.equal(readFileSync(path.join(result.backup, "takeover.json"), "utf8"), before, "the backup is the file as it was");
    assert.deepEqual(storeSummary(deps).migrations.at(-1), result, "recorded in the store");

    // Once only: a takeover written after it is a new one's (settling ends those itself).
    updateTakeover("th_settled", () => held(BOT_ID), { takeoverFile });
    assert.equal(clearSettledTakeovers(deps), null);
    assert.equal(readTakeovers({ takeoverFile }).threads.th_settled.state, "taken-over");
  });

  it("runs from ensureThreadStore (the first command of this version); nothing stale: recorded, no backup", () => {
    const home = newHome();
    return withHome(home, () => {
      upsertThread({ bot: BOT_ID, threadId: "th_settled", backend: "t3", createdAt: T0 });
      settleThreads([{ threadId: "th_settled" }]);
      updateTakeover("th_settled", () => held(BOT_ID));
      ensureThreadStore();
      assert.deepEqual(readTakeovers().threads, {});
      assert.equal(storeSummary().migrations.at(-1).cleared, 1);
      assert.ok(existsSync(takeoverStatePath()));

      const clean = mkdtempSync(path.join(tmpdir(), "gd-thread-actions-clean-"));
      upsertThread({ bot: BOT_ID, threadId: "th_a", backend: "t3", createdAt: T0 }, { dir: clean });
      writeFileSync(path.join(clean, "takeover.json"), JSON.stringify({ threads: { th_a: held(BOT_ID) } }));
      const r = clearSettledTakeovers({ dir: clean });
      assert.deepEqual([r.cleared, r.backup], [0, null]);
      assert.ok(!existsSync(path.join(clean, "migrate-backup")));
    });
  });

  it("no takeover.json, or no store yet: nothing looked at, nothing written", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-thread-actions-none-"));
    assert.equal(clearSettledTakeovers({ dir }), null, "no store");
    upsertThread({ bot: BOT_ID, threadId: "th_a", backend: "t3", createdAt: T0 }, { dir });
    const active = path.join(dir, "threads.active.json");
    const text = readFileSync(active, "utf8");
    assert.equal(clearSettledTakeovers({ dir }), null, "no takeover.json");
    assert.equal(readFileSync(active, "utf8"), text);
  });

  it("an unreadable takeover.json never stops a command: ensureThreadStore goes on, and the migration waits", () => {
    const home = newHome();
    return withHome(home, () => {
      upsertThread({ bot: BOT_ID, threadId: "th_a", backend: "t3", createdAt: T0 });
      settleThreads([{ threadId: "th_a" }]);
      writeFileSync(takeoverStatePath(), "{oops");
      assert.doesNotThrow(() => ensureThreadStore());
      assert.ok(!storeSummary().migrations.some((m) => m.name === SETTLED_TAKEOVERS_MIGRATION));
    });
  });
});

describe("the codex backend settles and unsettles (its session's marks, its thread archived in the ChatGPT app)", () => {
  it("settle and unsettle mark the session and archive and unarchive its thread; archive, unarchive, rename and fork are refused", async () => {
    const threads = { [codexUuid(7)]: { status: { type: "notLoaded" }, archived: false } };
    const daemon = await startFakeDaemon({ handlers: archiveAwareHandlers(threads) });
    const saved = { home: process.env.CODEX_HOME, bin: process.env.GROKBOT_DISPATCHER_CODEX_BIN };
    try {
      await withHome(newHome(), async () => {
        // The fake daemon's Codex home, and no real `codex` to start.
        process.env.CODEX_HOME = daemon.home;
        process.env.GROKBOT_DISPATCHER_CODEX_BIN = path.join(daemon.home, "no-codex-here");
        const threadId = `codex-${codexUuid(7)}`;
        recordSession({ threadId, bot: BOT_ID, backend: "codex", sessionId: codexUuid(7), state: "idle" });
        const worker = openWorker({ backend: codexBackend });
        assert.deepEqual(await worker.organize.settle(threadId), { settled: true, app: { archived: true } });
        assert.ok(findSession(threadId).settledAt);
        assert.equal(threads[codexUuid(7)].archived, true);
        assert.deepEqual(await worker.organize.unsettle(threadId), { settled: false, app: { archived: false } });
        assert.equal(findSession(threadId).settledAt, undefined);
        assert.equal(threads[codexUuid(7)].archived, false);
        await assert.rejects(worker.organize.archive(threadId), { code: "unsupported-capability" });
        await assert.rejects(worker.organize.unarchive(threadId), { code: "unsupported-capability" });
        await assert.rejects(worker.organize.settle(`codex-${codexUuid(8)}`), { code: "no-thread-match" });
        await assert.rejects(worker.organize.rename(threadId, "x"), { code: "unsupported-capability" });
        await assert.rejects(worker.organize.fork({ threadId }), { code: "unsupported-capability" });
      });
    } finally {
      for (const [k, v] of [["CODEX_HOME", saved.home], ["GROKBOT_DISPATCHER_CODEX_BIN", saved.bin]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await daemon.close();
    }
  });

  it("a session settled mid-turn is still followed until that turn ends, so the watcher can move it to Settled", () => {
    const rec = (n, o) => ({ threadId: `codex-${codexUuid(n)}`, bot: BOT_ID, backend: "codex", sessionId: codexUuid(n), ...o });
    const registry = {
      sessions: Object.fromEntries(
        [
          rec(1, { state: "busy", settledAt: T0 }),
          rec(2, { state: "waiting-approval", archivedAt: T0 }),
          rec(3, { state: "idle", settledAt: T0 }),
          rec(4, { state: "idle" }),
          rec(5, { state: "stopped" }),
        ].map((r) => [r.threadId, r]),
      ),
    };
    assert.deepEqual([...wantedSessions(registry).keys()].sort(), [codexUuid(1), codexUuid(2), codexUuid(4)].sort());
  });
});

describe("doctor", () => {
  it("every backend's state with its hint, on stdout as JSON and one line each on stderr", async () => {
    const lines = [];
    const backends = [
      { name: "t3", connect: async () => ({}), health: { status: async () => ({ label: "T3 Code", state: "ready" }) } },
      { name: "claude", connect: async () => ({}), health: { status: async () => ({ label: "Claude Code", state: "needs-login", hint: "Run `claude` and sign in (/login)." }) } },
      { name: "codex", connect: async () => ({}), health: { status: async () => ({ label: "Codex", state: "unreachable", detail: "`codex login status` timed out", hint: "Run it in a terminal." }) } },
    ];
    const out = await runDoctor({}, "doctor", { backends, stderr: { write: (t) => lines.push(t) }, watcherStatus: () => ({ running: false, reason: "no-pid-file" }) });
    assert.equal(out.ok, true);
    assert.equal(out.selected, "t3");
    assert.equal(out.ready, true);
    assert.deepEqual(out.backends.map((b) => [b.backend, b.state]), [["t3", "ready"], ["claude", "needs-login"], ["codex", "unreachable"]]);
    assert.deepEqual(out.watcher, { running: false, reason: "no-pid-file" });
    assert.deepEqual(lines, [
      "T3 Code: ready\n",
      "Claude Code: needs login. Run `claude` and sign in (/login).\n",
      "Codex: unreachable (`codex login status` timed out). Run it in a terminal.\n",
    ]);
  });
});
