/**
 * The setup page: HTML, CSS and JS as plain strings, each served from its own same-origin path, so the
 * CSP needs no 'unsafe-inline' (no inline script, style or style attribute anywhere). No external assets.
 * Past 400 lines because the three assets are one page: split, they would need a shared escape and id contract.
 */

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** The input for a bot's display name, filled with the one kept (if any). */
function nameInput(value) {
  return `<label for="name">Bot name</label>
      <input id="name" name="name" type="text" autocomplete="off" spellcheck="false" required maxlength="64" value="${escapeHtml(value ?? "")}">`;
}

/**
 * The page for one setup session. `bot` (the agent ID --bot gave) is shown, under its display name `botName`
 * when it has one, and sent with the save; without it the page asks for the bot's agent ID. Either way it asks
 * for the display name (filled with the one kept). `csrfCookie` names the cookie app.js copies into the X-CSRF-Token header. The form posts JSON from app.js; its own method/action only matter
 * without JS, and then the server refuses the form post (wrong content type), so the key never lands in a URL.
 */
export function renderPage({ bot = null, botName = null, csrfCookie }) {
  const botField = bot
    ? `<p class="bot">Bot <strong id="bot-name">${escapeHtml(botName ?? bot)}</strong> <span class="bot-id">${escapeHtml(bot)}</span></p>
    ${nameInput(botName)}`
    : `<label for="bot">Bot ID</label>
      <input id="bot" name="bot" type="text" autocomplete="off" spellcheck="false" required maxlength="36" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx">
      <p class="hint">The bot's Grok Bot agent ID (not a secret; your bot can tell you its own).</p>
    ${nameInput(null)}`;
  return `<!doctype html>
<html lang="en" data-csrf="${escapeHtml(csrfCookie)}" data-mode="setup">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>grokbot-dispatcher setup</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
<main>
  <h1>Connect your bot's webhook</h1>
  <p class="hint">Paste the <strong>Webhook URL</strong> and the <strong>Authorization header</strong> from your bot's routine panel. The key is saved on this computer only and is never shown again.</p>
  <form id="setup" method="post" action="/api/save" autocomplete="off">
    ${botField}
    <label for="url">Webhook URL</label>
    <input id="url" name="url" type="url" autocomplete="off" spellcheck="false" required placeholder="https://">
    <label for="key">Webhook key</label>
    <input id="key" name="key" type="password" autocomplete="off" spellcheck="false" required placeholder="Authorization: Bearer …">
    <button id="test" type="button">Send test</button>
    <p id="test-result" class="test-result" role="status" hidden></p>
    <button id="save" type="submit">Save</button>
    <p id="error" class="error" role="alert" hidden></p>
  </form>
  <section id="done" class="done" hidden>
    <h2>Saved</h2>
    <dl>
      <dt>Bot</dt><dd id="done-bot"></dd>
      <dt>Webhook host</dt><dd id="done-host"></dd>
      <dt>Key</dt><dd>key set ✓</dd>
    </dl>
    <p class="hint">This page closes itself in a few seconds. You can close the tab.</p>
  </section>
</main>
</body>
</html>
`;
}

/**
 * The status page: shows watcher state, the backend's reachability, and each bot's connector info.
 * JS fetches /api/status every 10 s (keeping the session alive) and renders the results.
 * Clicking "Set up" on a bot row switches inline to the setup form, no new link.
 */
export function renderStatusPage({ csrfCookie }) {
  return `<!doctype html>
<html lang="en" data-csrf="${escapeHtml(csrfCookie)}" data-mode="status">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>grokbot-dispatcher</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
<main>
  <section id="status-view">
    <h1>grokbot-dispatcher</h1>
    <div id="status-panel" class="status-panel" aria-live="polite">
      <p class="hint">Loading…</p>
    </div>
    <div id="status-bots" class="status-bots"></div>
    <div class="new-bot-row">
      <label for="new-bot-id" class="sr-only">New bot's agent ID</label>
      <input id="new-bot-id" type="text" autocomplete="off" spellcheck="false" maxlength="36" placeholder="New bot's agent ID…">
      <label for="new-bot-name" class="sr-only">New bot's name</label>
      <input id="new-bot-name" type="text" autocomplete="off" spellcheck="false" maxlength="64" placeholder="Name…">
      <button id="new-bot-setup" type="button">Set up</button>
    </div>
    <p id="new-bot-error" class="error" role="alert" hidden></p>
    <section class="sessions-section">
      <h2>Sessions</h2>
      <div id="sessions-list"><p class="hint">Loading…</p></div>
    </section>
    <section class="backend-info">
      <h2>Backend</h2>
      <p class="backend-note">T3 Code, Claude Code and Codex are supported.</p>
      <label class="toggle-row" for="remote-control-toggle">
        <input id="remote-control-toggle" type="checkbox">
        Show Claude Code sessions at claude.ai/code (Remote Control)
      </label>
      <p id="remote-control-note" class="hint">Takes effect on the next launch on the claude backend.</p>
    </section>
  </section>

  <section id="setup-view" hidden>
    <button id="back-btn" type="button" class="back-btn">← Back</button>
    <h1>Connect webhook</h1>
    <p class="hint">Paste the <strong>Webhook URL</strong> and the <strong>Authorization header</strong> from your bot's routine panel. The key is saved on this computer only and is never shown again.</p>
    <form id="setup" method="post" action="/api/save" autocomplete="off">
      <p class="bot">Bot <strong id="bot-name"></strong> <span id="bot-id" class="bot-id"></span></p>
      <input id="bot-hidden" name="bot" type="hidden">
      ${nameInput(null)}
      <label for="url">Webhook URL</label>
      <input id="url" name="url" type="url" autocomplete="off" spellcheck="false" required placeholder="https://">
      <label for="key">Webhook key</label>
      <input id="key" name="key" type="password" autocomplete="off" spellcheck="false" required placeholder="Authorization: Bearer …">
      <button id="test" type="button">Send test</button>
      <p id="test-result" class="test-result" role="status" hidden></p>
      <button id="save" type="submit">Save</button>
      <p id="error" class="error" role="alert" hidden></p>
    </form>
    <section id="done" class="done" hidden>
      <h2>Saved</h2>
      <dl>
        <dt>Bot</dt><dd id="done-bot"></dd>
        <dt>Webhook host</dt><dd id="done-host"></dd>
        <dt>Key</dt><dd>key set ✓</dd>
      </dl>
    </section>
  </section>
</main>
</body>
</html>
`;
}

export const PAGE_CSS = `:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; background: #f6f7f9; color: #1d2330; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 30rem; margin: 3rem auto; padding: 2rem; background: #fff; border: 1px solid #e3e6eb; border-radius: 12px; }
h1 { margin: 0 0 .5rem; font-size: 1.3rem; }
h2 { margin: 1.25rem 0 .4rem; font-size: 1rem; color: #374151; }
.hint { color: #5b6475; font-size: .9rem; margin: 0 0 1.25rem; }
.bot { margin: 0 0 1rem; }
.bot-id { color: #5b6475; font: .8rem ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
label { display: block; margin: 1rem 0 .3rem; font-weight: 600; font-size: .9rem; }
input { width: 100%; padding: .55rem .7rem; border: 1px solid #c9ced6; border-radius: 8px; font: inherit; background: #fff; color: inherit; }
input:focus { outline: 2px solid #3b82f6; outline-offset: 1px; border-color: #3b82f6; }
button { margin-top: 1.5rem; width: 100%; padding: .65rem; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
button:hover { background: #1d4ed8; }
button:disabled { background: #93a4c3; cursor: default; }
#test { background: #6b7280; }
#test:hover { background: #4b5563; }
#test:disabled { background: #93a4c3; }
.error { margin: 1rem 0 0; padding: .6rem .8rem; border-radius: 8px; background: #fdecec; color: #a4141b; font-size: .9rem; }
.test-result { margin: .5rem 0 0; padding: .6rem .8rem; border-radius: 8px; font-size: .9rem; }
.test-result.ok { background: #ecfdf5; color: #065f46; }
.test-result.fail { background: #fdecec; color: #a4141b; }
.done dl { display: grid; grid-template-columns: auto 1fr; gap: .35rem 1rem; margin: 0 0 1rem; }
.done dt { color: #5b6475; }
.done dd { margin: 0; font-weight: 600; }
[hidden] { display: none !important; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
.status-panel { background: #f6f7f9; border: 1px solid #e3e6eb; border-radius: 8px; padding: .75rem 1rem; margin-bottom: 1.25rem; font-size: .9rem; }
.status-row { display: flex; gap: 1.5rem; flex-wrap: wrap; }
.status-item { display: flex; gap: .4rem; align-items: center; }
.dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.dot-ok { background: #22c55e; }
.dot-warn { background: #f59e0b; }
.dot-off { background: #9ca3af; }
.status-bots { margin-bottom: 1rem; }
.bot-row { display: flex; align-items: center; gap: .75rem; padding: .5rem 0; border-bottom: 1px solid #f0f2f5; }
.bot-row:last-child { border-bottom: 0; }
.bot-row-name { font-weight: 600; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bot-row-info { color: #5b6475; font-size: .85rem; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bot-row-error { color: #a4141b; font-size: .85rem; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.setup-btn { margin-top: 0; width: auto; padding: .35rem .85rem; font-size: .875rem; flex-shrink: 0; }
.new-bot-row { display: flex; gap: .5rem; align-items: center; margin-top: .75rem; }
.new-bot-row input { margin: 0; flex: 1; }
.new-bot-row button { margin-top: 0; width: auto; padding: .5rem 1rem; font-size: .875rem; flex-shrink: 0; }
.backend-info { margin-top: 1.5rem; padding-top: 1.25rem; border-top: 1px solid #e3e6eb; }
.backend-note { color: #6b7280; font-size: .9rem; margin: 0; }
.back-btn { margin-top: 0; margin-bottom: 1rem; width: auto; padding: .4rem .9rem; background: #6b7280; font-size: .875rem; }
.back-btn:hover { background: #4b5563; }
.sessions-section { margin-top: 1.5rem; padding-top: 1.25rem; border-top: 1px solid #e3e6eb; }
.session-row { display: flex; align-items: center; gap: .6rem; padding: .5rem 0; border-bottom: 1px solid #f0f2f5; flex-wrap: wrap; }
.session-row:last-child { border-bottom: 0; }
.session-row-title { font-weight: 600; flex: 1 1 10rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-row-info { color: #5b6475; font-size: .8rem; flex: 2 1 14rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.copy-btn { margin-top: 0; width: auto; padding: .3rem .7rem; font-size: .8rem; flex-shrink: 0; background: #6b7280; }
.app-link { font-size: .8rem; flex-shrink: 0; white-space: nowrap; }
.copy-btn:hover { background: #4b5563; }
.toggle-row { display: flex; align-items: center; gap: .5rem; margin: 1rem 0 0; font-weight: 400; font-size: .9rem; cursor: pointer; }
.toggle-row input { width: auto; margin: 0; padding: 0; }
`;

export const PAGE_JS = `"use strict";
(function () {
  var mode = document.documentElement.dataset.mode || "setup";

  function csrfToken() {
    var name = document.documentElement.dataset.csrf || "";
    var parts = document.cookie.split(/;\\s*/);
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf("=");
      if (eq > 0 && parts[i].slice(0, eq) === name) return decodeURIComponent(parts[i].slice(eq + 1));
    }
    return "";
  }

  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // Incremented on each test click and on each bot switch (openSetup); stale callbacks check this.
  var testEpoch = 0;

  // ── Setup mode ──────────────────────────────────────────────────────────────

  function initSetupMode(botName) {
    var form = document.getElementById("setup");
    var errorBox = document.getElementById("error");
    var saveBtn = document.getElementById("save");
    var testBtn = document.getElementById("test");
    var testResult = document.getElementById("test-result");
    var keyInput = document.getElementById("key");

    if (!form) return;

    function showError(text) {
      errorBox.textContent = text;
      errorBox.hidden = false;
    }

    function formBody() {
      var botInput = document.getElementById("bot");
      var botHidden = document.getElementById("bot-hidden");
      var nameField = document.getElementById("name");
      var body = { url: document.getElementById("url").value, key: keyInput.value };
      if (nameField) body.name = nameField.value;
      if (botInput) body.bot = botInput.value;
      else if (botHidden) body.bot = botHidden.value;
      else if (botName) body.bot = botName;
      return body;
    }

    testBtn.addEventListener("click", function () {
      var myEpoch = ++testEpoch;
      testResult.hidden = true;
      testResult.className = "test-result";
      errorBox.hidden = true;
      testBtn.disabled = true;
      fetch("/api/send-test", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify(formBody())
      })
        .then(function (res) {
          return res.json().catch(function () { return { ok: false, error: "Unexpected answer (HTTP " + res.status + ")" }; });
        })
        .then(function (data) {
          if (testEpoch !== myEpoch) return;
          testBtn.disabled = false;
          if (!data || !data.ok) {
            testResult.textContent = (data && data.error) || "Could not send test";
            testResult.className = "test-result fail";
            testResult.hidden = false;
            return;
          }
          testResult.textContent = data.tested.message;
          testResult.className = "test-result " + (data.tested.ok ? "ok" : "fail");
          testResult.hidden = false;
        })
        .catch(function () {
          if (testEpoch !== myEpoch) return;
          testBtn.disabled = false;
          testResult.textContent = "The setup page has closed. Ask your bot for a new link.";
          testResult.className = "test-result fail";
          testResult.hidden = false;
        });
    });

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      errorBox.hidden = true;
      testResult.hidden = true;
      var body = formBody();
      saveBtn.disabled = true;
      fetch("/api/save", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken() },
        body: JSON.stringify(body)
      })
        .then(function (res) {
          return res.json().catch(function () { return { ok: false, error: "Unexpected answer (HTTP " + res.status + ")" }; });
        })
        .then(function (data) {
          if (!data || !data.ok) {
            saveBtn.disabled = false;
            showError((data && data.error) || "Could not save");
            return;
          }
          keyInput.value = "";
          form.hidden = true;
          document.getElementById("done-bot").textContent = (data.saved.name ? data.saved.name + " · " : "") + data.saved.bot;
          document.getElementById("done-host").textContent = data.saved.urlHost || "";
          document.getElementById("done").hidden = false;
        })
        .catch(function () {
          saveBtn.disabled = false;
          showError("The setup page has closed. Ask your bot for a new link.");
        });
    });
  }

  // ── Status mode ─────────────────────────────────────────────────────────────

  function initStatusMode() {
    var statusPanel = document.getElementById("status-panel");
    var statusBots = document.getElementById("status-bots");
    var statusView = document.getElementById("status-view");
    var setupView = document.getElementById("setup-view");
    var backBtn = document.getElementById("back-btn");
    var newBotId = document.getElementById("new-bot-id");
    var newBotName = document.getElementById("new-bot-name");
    var newBotError = document.getElementById("new-bot-error");
    var newBotSetup = document.getElementById("new-bot-setup");
    var sessionsList = document.getElementById("sessions-list");
    var rcToggle = document.getElementById("remote-control-toggle");
    var rcNote = document.getElementById("remote-control-note");
    var rcDefaultNote = rcNote ? rcNote.textContent : "";
    var rcBusy = false;
    var pollTimer = null;

    function renderStatus(s) {
      var w = s.watcher;
      var b = s.backend || {};
      var wDot = w.running ? "dot-ok" : "dot-off";
      var bDot = b.reachable ? "dot-ok" : "dot-warn";
      var wLabel = w.running
        ? ("Watcher: running" + (w.trackedThreads != null ? " · " + w.trackedThreads + " thread" + (w.trackedThreads === 1 ? "" : "s") : ""))
        : ("Watcher: " + (w.reason || "stopped"));
      var bName = b.label || b.name || "Backend";
      var bLabel = b.reachable ? (bName + ": reachable") : (bName + ": " + (b.error || "unreachable"));
      statusPanel.innerHTML =
        '<div class="status-row">' +
        '<span class="status-item"><span class="dot ' + esc(wDot) + '"></span>' + esc(wLabel) + '</span>' +
        '<span class="status-item"><span class="dot ' + esc(bDot) + '"></span>' + esc(bLabel) + '</span>' +
        (w.lastError ? '<span class="status-item" style="color:#a4141b">Error: ' + esc(w.lastError) + '</span>' : "") +
        "</div>";
    }

    function renderBots(bots) {
      if (!bots || bots.length === 0) {
        statusBots.innerHTML = '<p class="hint">No bots configured yet.</p>';
        return;
      }
      statusBots.innerHTML = bots.map(function (b) {
        var info = b.error
          ? '<span class="bot-row-error">' + esc(b.error) + '</span>'
          : '<span class="bot-row-info">' + esc(b.connector || "grokbot") + (b.urlHost ? " · " + esc(b.urlHost) : "") + '</span>';
        return '<div class="bot-row">' +
          '<span class="bot-row-name" title="' + esc(b.bot) + '">' + esc(b.name || b.bot) + '</span>' +
          info +
          '<button class="setup-btn" data-bot="' + esc(b.bot) + '" data-name="' + esc(b.name || "") + '" type="button">Set up</button>' +
          "</div>";
      }).join("");
      statusBots.querySelectorAll(".setup-btn").forEach(function (btn) {
        btn.addEventListener("click", function () { openSetup(btn.dataset.bot, btn.dataset.name); });
      });
    }

    function statusLabel(status) {
      return { running: "running", waiting: "waiting", idle: "idle", "taken-over": "taken over", unknown: "unknown" }[status] || status;
    }

    function statusDot(status) {
      if (status === "running") return "dot-ok";
      if (status === "waiting" || status === "taken-over") return "dot-warn";
      return "dot-off";
    }

    function renderSessions(sessions) {
      if (!sessionsList) return;
      if (!sessions || sessions.length === 0) {
        sessionsList.innerHTML = '<p class="hint">No sessions yet.</p>';
        return;
      }
      sessionsList.innerHTML = sessions.map(function (s, i) {
        var info = esc(s.botName || s.bot) + " · " + esc(s.backend) + (s.lastActivityAt ? " · " + esc(s.lastActivityAt) : "");
        return '<div class="session-row">' +
          '<span class="status-item"><span class="dot ' + esc(statusDot(s.status)) + '"></span></span>' +
          '<span class="session-row-title">' + esc(s.title || s.threadId) + '</span>' +
          '<span class="session-row-info">' + info + " · " + esc(statusLabel(s.status)) + '</span>' +
          (s.open ? '<button class="copy-btn" type="button" data-cmd="' + esc(s.open) + '" data-index="' + i + '">Copy open command</button>' : "") +
          (s.appLink ? '<a class="app-link" href="' + esc(s.appLink) + '">Open in app</a>' : "") +
          "</div>";
      }).join("");
      sessionsList.querySelectorAll(".copy-btn").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var cmd = btn.dataset.cmd;
          var original = "Copy open command";
          var show = function (text) {
            btn.textContent = text;
            setTimeout(function () { btn.textContent = original; }, 1500);
          };
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(cmd).then(function () { show("Copied"); }, function () { show("Copy failed — select it: " + cmd); });
          } else {
            show("Copy failed — select it: " + cmd);
          }
        });
      });
    }

    function renderRemoteControl(enabled) {
      if (!rcToggle || rcBusy) return;
      rcToggle.checked = Boolean(enabled);
    }

    if (rcToggle) {
      rcToggle.addEventListener("change", function () {
        var wanted = rcToggle.checked;
        rcBusy = true;
        rcToggle.disabled = true;
        if (rcNote) { rcNote.textContent = "Saving…"; rcNote.className = "hint"; }
        fetch("/api/remote-control", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken() },
          body: JSON.stringify({ on: wanted })
        })
          .then(function (res) { return res.json().catch(function () { return { ok: false, error: "Unexpected answer (HTTP " + res.status + ")" }; }); })
          .then(function (data) {
            rcBusy = false;
            rcToggle.disabled = false;
            if (!data || !data.ok) {
              rcToggle.checked = !wanted;
              if (rcNote) { rcNote.textContent = (data && data.error) || "Could not save"; rcNote.className = "error"; }
              return;
            }
            rcToggle.checked = data.enabled;
            if (rcNote) { rcNote.textContent = rcDefaultNote; rcNote.className = "hint"; }
          })
          .catch(function () {
            rcBusy = false;
            rcToggle.disabled = false;
            rcToggle.checked = !wanted;
            if (rcNote) { rcNote.textContent = "The setup page has closed. Ask your bot for a new link."; rcNote.className = "error"; }
          });
      });
    }

    function poll() {
      fetch("/api/status", { credentials: "same-origin", headers: { Accept: "application/json" } })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (!data || !data.ok) return;
          renderStatus(data.status);
          renderBots(data.status.bots);
          renderSessions(data.status.sessions);
          renderRemoteControl(data.status.claudeRemoteControl);
        })
        .catch(function () {});
    }

    function startPolling() {
      poll();
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(poll, 10000);
    }

    function stopPolling() {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    }

    function openSetup(botId, botName) {
      testEpoch++;
      stopPolling();
      document.getElementById("bot-name").textContent = botName || botId;
      document.getElementById("bot-id").textContent = botName ? botId : "";
      document.getElementById("bot-hidden").value = botId;
      document.getElementById("name").value = botName || "";
      document.getElementById("url").value = "";
      document.getElementById("key").value = "";
      var doneSection = document.getElementById("done");
      var setupForm = document.getElementById("setup");
      if (doneSection) doneSection.hidden = true;
      if (setupForm) setupForm.hidden = false;
      var errBox = document.getElementById("error");
      if (errBox) errBox.hidden = true;
      var testResult = document.getElementById("test-result");
      if (testResult) { testResult.hidden = true; testResult.className = "test-result"; }
      statusView.hidden = true;
      setupView.hidden = false;
    }

    backBtn.addEventListener("click", function () {
      setupView.hidden = true;
      statusView.hidden = false;
      startPolling();
    });

    // A Grok Bot agent ID: a UUID (the server checks it again on save).
    var BOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    newBotSetup.addEventListener("click", function () {
      var id = newBotId.value.trim();
      var name = newBotName.value.trim();
      newBotError.hidden = true;
      if (!BOT_ID_RE.test(id)) {
        newBotError.textContent = "The agent ID is a UUID (8-4-4-4-12 hex digits). Your bot can tell you its own.";
        newBotError.hidden = false;
        newBotId.focus();
        return;
      }
      if (!name) { newBotName.focus(); return; }
      openSetup(id.toLowerCase(), name);
    });

    [newBotId, newBotName].forEach(function (input) {
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { newBotSetup.click(); }
      });
    });

    startPolling();
  }

  // ── Bootstrap ────────────────────────────────────────────────────────────────

  if (mode === "status") {
    initSetupMode(null);
    initStatusMode();
  } else {
    initSetupMode(null);
  }
})();
`;
