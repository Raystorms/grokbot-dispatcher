// The setup page's row actions and Config tab as its script runs them (against the fake DOM in setup-ui-helpers.js):
// each row's Settle / Reactivate / Take over / Hand back by its state, the action shown under way at once, the toasts,
// the bulk Settle behind its confirm dialog, every backend's status and the merge method.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { actionOutcome, rowHtml } from "../lib/setup-ui/page-client.js";
import { fakePage, runPage } from "./setup-ui-helpers.js";
import { BOT_ID, THREAD_ID } from "./fixtures.js";

const NOW = Date.parse("2026-10-30T09:00:00Z");
const row = (o = {}) => ({ threadId: THREAD_ID, state: "active", bot: BOT_ID, botName: "CoreBot", backend: "t3", title: "Fix login", status: "idle", runStatus: "completed", prUrls: [], canSettle: true, takeover: null, pending: null, ...o });
const actionsOf = (html) => [...html.matchAll(/data-action="([^"]+)"[^>]*aria-label="([^"]+)"([^>]*)>/g)].map((m) => [m[1], m[2], /disabled/.test(m[3])]);

describe("a row's actions follow its state", () => {
  it("Active: Take over and Settle; held by the user (taken over or stepped in): Hand back; Settled: Reactivate", () => {
    assert.deepEqual(actionsOf(rowHtml(row(), NOW)), [["takeover", "Take over Fix login", false], ["settle", "Settle Fix login", false]]);
    for (const takeover of ["taken-over", "paused"]) {
      assert.deepEqual(actionsOf(rowHtml(row({ status: "taken-over", takeover }), NOW)), [["handback", "Hand Fix login back to CoreBot", false], ["settle", "Settle Fix login", false]], takeover);
    }
    assert.match(rowHtml(row({ status: "taken-over", takeover: "paused" }), NOW), />stepped in</);
    assert.deepEqual(actionsOf(rowHtml(row({ state: "settled" }), NOW)), [["unsettle", "Reactivate Fix login", false]]);
  });

  it("each is an icon button with a tooltip and an aria-label, as the copy buttons are", () => {
    const html = rowHtml(row(), NOW);
    assert.match(html, /<button type="button" class="icon-btn icon-act act-settle" data-action="settle" data-thread="[^"]+" data-tip="Settle \(stop tracking, no wake\)" aria-label="Settle Fix login"><svg/);
  });

  it("a move under way: its badge says so, its buttons and checkbox are off; a backend that can't settle: no Settle, no checkbox", () => {
    const busy = rowHtml(row({ pending: "settling" }), NOW);
    assert.match(busy, />settling</);
    assert.ok(actionsOf(busy).every(([, , off]) => off), "buttons off");
    assert.match(busy, /class="row-select"[^>]*disabled/);
    assert.match(busy, /aria-busy="true"/);
    const cannot = rowHtml(row({ canSettle: false }), NOW);
    assert.deepEqual(actionsOf(cannot).map(([a]) => a), ["takeover"]);
    assert.match(cannot, /class="row-select"[^>]*disabled/);
    assert.match(rowHtml(row(), NOW, true), /class="is-selected"[^]*class="row-select"[^>]*checked/);
  });

  it("a Settled row says when its thread was already deleted in the backend when it was settled", () => {
    assert.match(rowHtml(row({ state: "settled", note: "deleted in the backend before it was settled" }), NOW), /<span class="sub">deleted in the backend before it was settled<\/span>/);
    assert.doesNotMatch(rowHtml(row({ state: "active", note: "x" }), NOW), /class="sub">x</);
  });

  it("a toast tells the settled, the already deleted and the already archived apart", () => {
    const titleOf = (id) => ({ a: "Fix login" })[id] ?? "";
    const gone = (threadId) => ({ threadId, ok: true, alreadyDeleted: true });
    const arch = (threadId) => ({ threadId, ok: true, alreadyArchived: true });
    const many = (make, n, from) => Array.from({ length: n }, (_, i) => make(`${from}${i}`));
    assert.deepEqual(actionOutcome("settle", { results: [...many(gone, 16, "g"), ...many(arch, 3, "r")] }, titleOf), { ok: "16 already deleted, 3 already archived: the watcher stops tracking them, no wake sent.", error: "" });
    assert.deepEqual(actionOutcome("settle", { results: [{ threadId: "a", ok: true }, gone("g"), arch("r"), arch("s"), { threadId: "b", ok: false, error: "T3 refused" }] }, titleOf), { ok: "", error: "1 settled, 1 already deleted, 2 already archived, 1 failed: T3 refused" });
    assert.deepEqual(actionOutcome("settle", { results: [arch("a")] }, titleOf), { ok: "Fix login was already archived: it is settled, no wake sent.", error: "" });
    assert.deepEqual(actionOutcome("settle", { results: [arch("r"), arch("s")] }, titleOf), { ok: "2 already archived: the watcher stops tracking them, no wake sent.", error: "" });
  });

  it("what a toast says: how many were done, and why each that failed did", () => {
    const titleOf = (id) => ({ a: "Fix login", b: "Docs" })[id] ?? "";
    assert.deepEqual(actionOutcome("settle", { results: [{ threadId: "a", ok: true }] }, titleOf), { ok: "Settled Fix login: the watcher stops tracking it, no wake sent.", error: "" });
    // Some done and one failed: one message, with the numbers and the reason.
    assert.deepEqual(actionOutcome("settle", { results: [{ threadId: "a", ok: true }, { threadId: "c", ok: true }, { threadId: "b", ok: false, error: "T3 refused" }] }, titleOf), {
      ok: "",
      error: "2 settled, 1 failed: T3 refused",
    });
    // A thread the backend had deleted counts as settled, said apart.
    const gone = (threadId) => ({ threadId, ok: true, alreadyDeleted: true });
    assert.deepEqual(actionOutcome("settle", { results: [{ threadId: "a", ok: true }, { threadId: "c", ok: true }, gone("d"), gone("e")] }, titleOf), {
      ok: "2 settled, 2 already deleted: the watcher stops tracking them, no wake sent.",
      error: "",
    });
    assert.deepEqual(actionOutcome("settle", { results: [gone("d"), gone("e"), { threadId: "b", ok: false, error: "T3 refused" }, { threadId: "c", ok: false, error: "T3 refused" }] }, titleOf), {
      ok: "",
      error: "2 already deleted, 2 failed: T3 refused",
    });
    assert.deepEqual(actionOutcome("settle", { results: [gone("a")] }, titleOf), { ok: "Fix login was already deleted: it is settled, no wake sent.", error: "" });
    assert.deepEqual(actionOutcome("settle", { results: [gone("d"), gone("e")] }, titleOf), { ok: "2 already deleted: the watcher stops tracking them, no wake sent.", error: "" });
    assert.deepEqual(actionOutcome("unsettle", { results: [{ threadId: "a", ok: true }, { threadId: "b", ok: false, error: "x" }, { threadId: "c", ok: false, error: "y" }] }, titleOf), { ok: "", error: "1 reactivated, 2 failed: x · y" });
    assert.deepEqual(actionOutcome("handback", { results: [{ threadId: "a", ok: false, error: "x" }, { threadId: "b", ok: false, error: "x" }] }, titleOf), { ok: "", error: "Could not hand back 2 threads: x" });
  });
});

/** A status page whose list holds `rows` and whose POSTs `onPost(url, body)` answers (a promise holds it). */
function pageWith(rows, onPost = () => ({ ok: true })) {
  const posts = [];
  const status = {
    watcher: { running: true, trackedThreads: rows.length },
    backends: [
      { backend: "t3", label: "T3 Code", state: "ready" },
      { backend: "claude", label: "Claude Code", state: "needs-login", hint: "Run `claude` and sign in (/login)." },
      { backend: "codex", label: "Codex", state: "not-installed", hint: "Install Codex (npm i -g @openai/codex)." },
    ],
    selected: "t3",
    bots: [],
    claudeRemoteControl: false,
    mergeMethod: { method: "squash", set: true, methods: ["merge", "squash", "rebase"] },
  };
  const page = fakePage({
    answer: (url, opts) => {
      if (opts?.method === "POST") {
        const body = JSON.parse(opts.body);
        posts.push([url, body]);
        return onPost(url, body);
      }
      if (url.startsWith("/api/threads")) return { ok: true, threads: rows, total: rows.length, counts: { active: rows.length, settled: 0 }, facets: { bots: [], backends: [] } };
      return { ok: true, status };
    },
  });
  return { page, posts };
}

/** A click on the row control `[data-action]` for `threadId`. */
function clickAction(page, action, threadId) {
  const btn = { disabled: false, getAttribute: (k) => ({ "data-action": action, "data-thread": threadId })[k] ?? null };
  page.el("threads-body").fire("click", { target: { closest: (sel) => (sel === "[data-action]" ? btn : null) } });
}

describe("the page's row actions", () => {
  it("Settle: the row shows settling at once, the server runs it, a toast says what was done, and the list is read again", async () => {
    let answer;
    const { page, posts } = pageWith([row()], () => new Promise((r) => (answer = r)));
    runPage(page);
    await page.settle();
    clickAction(page, "settle", THREAD_ID);
    await page.settle();
    assert.deepEqual(posts, [["/api/thread-action", { action: "settle", threadIds: [THREAD_ID] }]]);
    assert.match(page.el("threads-body").innerHTML, />settling</, "shown under way before the answer");
    assert.match(page.el("threads-body").innerHTML, /data-action="settle"[^>]*disabled/);
    const before = page.fetched.length;
    answer({ ok: true, action: "settle", results: [{ threadId: THREAD_ID, ok: true }], done: 1, failed: 0 });
    await page.settle();
    assert.match(page.el("toasts").innerHTML, /role="status"><span>Settled Fix login: the watcher stops tracking it, no wake sent\.</);
    assert.equal(page.el("announcer").textContent, "Settled Fix login: the watcher stops tracking it, no wake sent.");
    page.tick();
    await page.settle();
    assert.ok(page.fetched.slice(before).some((u) => u.startsWith("/api/threads")), "the list is read again");
  });

  it("an action that fails puts the row back as it was and says why in an alert toast", async () => {
    const { page } = pageWith([row()], () => ({ ok: true, action: "takeover", results: [{ threadId: THREAD_ID, ok: false, error: "takeover.json is locked" }], done: 0, failed: 1 }));
    runPage(page);
    await page.settle();
    clickAction(page, "takeover", THREAD_ID);
    await page.settle();
    assert.match(page.el("toasts").innerHTML, /role="alert"><span>Could not take over Fix login: takeover\.json is locked</);
    assert.doesNotMatch(page.el("threads-body").innerHTML, /taking over/);
    assert.match(page.el("threads-body").innerHTML, /data-action="takeover"(?![^>]*disabled)/, "its button works again");
  });

  it("a page that has closed: the toast says so, and the row is back", async () => {
    const { page } = pageWith([row()], () => new TypeError("fetch failed"));
    runPage(page);
    await page.settle();
    clickAction(page, "settle", THREAD_ID);
    await page.settle();
    assert.match(page.el("toasts").innerHTML, /Could not settle: the page has closed/);
    assert.doesNotMatch(page.el("threads-body").innerHTML, />settling</);
  });

  it("select all shown, then Settle selected asks first: Cancel sends nothing, OK settles every one", async () => {
    const rows = [row({ threadId: "th_1", title: "One" }), row({ threadId: "th_2", title: "Two" }), row({ threadId: "th_3", title: "Three", canSettle: false })];
    const { page, posts } = pageWith(rows, (_url, body) => ({ ok: true, action: body.action, results: body.threadIds.map((threadId) => ({ threadId, ok: true })), done: body.threadIds.length, failed: 0 }));
    const dialog = page.el("confirm-dialog");
    let opened = 0;
    dialog.showModal = () => { opened++; dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    runPage(page);
    await page.settle();
    assert.equal(page.el("bulk-bar").hidden, true, "no bar until something is selected");
    const all = page.el("select-all");
    all.checked = true;
    all.fire("change");
    assert.equal(page.el("bulk-bar").hidden, false);
    assert.equal(page.el("bulk-count").textContent, "2 selected", "a row that can't settle isn't selected");
    assert.equal(page.el("bulk-settle").hidden, false);
    assert.equal(page.el("bulk-reactivate").hidden, true, "Reactivate is the Settled tab's");

    page.el("bulk-settle").fire("click");
    assert.equal(opened, 1);
    assert.equal(page.el("confirm-title").textContent, "Settle 2 threads?");
    assert.match(page.el("confirm-text").textContent, /no bot is woken/);
    assert.equal(page.env.document.activeElement, page.el("confirm-cancel"), "Cancel has the keyboard first");
    page.el("confirm-cancel").fire("click");
    await page.settle();
    assert.deepEqual(posts, [], "Cancel sends nothing");
    assert.equal(page.env.document.activeElement, page.el("bulk-settle"), "and the keyboard goes back to the button");

    page.el("bulk-settle").fire("click");
    page.el("confirm-ok").fire("click");
    await page.settle();
    assert.deepEqual(posts, [["/api/thread-action", { action: "settle", threadIds: ["th_1", "th_2"] }]]);
    assert.match(page.el("toasts").innerHTML, /Settled 2 threads/);
    assert.equal(page.el("bulk-bar").hidden, true, "the selection is done with");
  });

  it("a bulk Settle with already archived threads reads the list at once and says so", async () => {
    const rows = ["th_1", "th_2"].map((threadId) => row({ threadId, title: threadId }));
    const results = [{ threadId: "th_1", ok: true, alreadyArchived: true }, { threadId: "th_2", ok: true, alreadyArchived: true }];
    const { page } = pageWith(rows, (_url, body) => ({ ok: true, action: body.action, results, done: 2, alreadyDeleted: 0, alreadyArchived: 2, failed: 0 }));
    const dialog = page.el("confirm-dialog");
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    runPage(page);
    await page.settle();
    page.el("select-all").checked = true;
    page.el("select-all").fire("change");
    page.el("bulk-settle").fire("click");
    const before = page.fetched.length;
    page.el("confirm-ok").fire("click");
    await page.settle();
    assert.match(page.el("toasts").innerHTML, /role="status"><span>2 already archived: the watcher stops tracking them, no wake sent\.</);
    assert.ok(page.fetched.slice(before).some((u) => u.startsWith("/api/threads")), "the list is read again without waiting for the timers");
  });

  it("a bulk Settle with some already deleted and one failed: one message with the numbers, the other rows done, the list read again at once", async () => {
    const rows = ["th_1", "th_2", "th_3", "th_4"].map((threadId) => row({ threadId, title: threadId }));
    const results = [{ threadId: "th_1", ok: true }, { threadId: "th_2", ok: true, alreadyDeleted: true }, { threadId: "th_3", ok: true, alreadyDeleted: true }, { threadId: "th_4", ok: false, error: "T3 could not be reached" }];
    const { page } = pageWith(rows, (_url, body) => ({ ok: true, action: body.action, results, done: 3, alreadyDeleted: 2, failed: 1 }));
    const dialog = page.el("confirm-dialog");
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    runPage(page);
    await page.settle();
    page.el("select-all").checked = true;
    page.el("select-all").fire("change");
    page.el("bulk-settle").fire("click");
    const before = page.fetched.length;
    page.el("confirm-ok").fire("click");
    await page.settle();
    const toasts = page.el("toasts").innerHTML;
    assert.match(toasts, /role="alert"><span>1 settled, 2 already deleted, 1 failed: T3 could not be reached</);
    assert.doesNotMatch(toasts, /role="status"/, "one message, not a success and an error");
    // The failed row is back as it was; the others are under way until the list says they moved.
    assert.match(page.el("threads-body").innerHTML, /data-thread="th_4"[^]*?data-action="settle"(?![^>]*disabled)/);
    assert.ok(page.fetched.slice(before).some((u) => u.startsWith("/api/threads")), "the list is read again without waiting for the timers");
  });

  it("Escape closes the confirm dialog as Cancel does", async () => {
    const { page, posts } = pageWith([row({ threadId: "th_1" }), row({ threadId: "th_2" })]);
    const dialog = page.el("confirm-dialog");
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    runPage(page);
    await page.settle();
    page.el("select-all").checked = true;
    page.el("select-all").fire("change");
    page.el("bulk-settle").fire("click");
    dialog.fire("cancel");
    await page.settle();
    assert.equal(dialog.open, false);
    assert.deepEqual(posts, []);
  });
});

describe("the page's Config tab", () => {
  it("every backend in the header and the Status card, with how to fix the ones not ready", async () => {
    const { page } = pageWith([]);
    runPage(page);
    await page.settle();
    const pills = page.el("status-pills").innerHTML;
    assert.match(pills, /dot-ok"><\/span>T3 Code<\/span>/, "ready: just its name");
    assert.match(pills, /title="Claude Code: needs login\. Run `claude` and sign in \(\/login\)\."><span class="dot dot-warn"><\/span>Claude Code <span class="pill-state">needs login<\/span>/);
    assert.match(pills, /Codex <span class="pill-state">not installed</);
    const panel = page.el("status-panel").innerHTML;
    assert.match(panel, /T3 Code <span class="chip">launches here<\/span>/);
    assert.match(panel, /<div class="backend-hint">Install Codex \(npm i -g @openai\/codex\)\.<\/div>/);
    assert.match(panel, /<div class="backend-hint">Run <code>claude<\/code> and sign in \(\/login\)\.<\/div>/, "a command in a hint shows as code, escaped");
  });

  it("the merge method shows the setting and saves a new one", async () => {
    const { page, posts } = pageWith([], (_url, body) => ({ ok: true, method: body.method, set: true }));
    runPage(page);
    await page.settle();
    const select = page.el("merge-method");
    assert.equal(select.value, "squash");
    select.value = "rebase";
    select.fire("change");
    await page.settle();
    assert.deepEqual(posts, [["/api/merge-method", { method: "rebase" }]]);
    assert.match(page.el("toasts").innerHTML, /Merge method saved: rebase and merge\./);
  });
});
