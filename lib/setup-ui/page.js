/**
 * The setup page: HTML, CSS and JS as plain strings, each served from its own same-origin path, so the
 * CSP needs no 'unsafe-inline' (no inline script, style or style attribute anywhere). No external assets.
 */

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/**
 * The page for one setup session. `bot` is shown (and sent with the save) when --bot was given; without it
 * the page asks for the bot's name. `csrfCookie` names the cookie app.js copies into the X-CSRF-Token header. The form posts JSON from app.js; its own method/action only matter
 * without JS, and then the server refuses the form post (wrong content type), so the key never lands in a URL.
 */
export function renderPage({ bot = null, csrfCookie }) {
  const botField = bot
    ? `<p class="bot">Bot <strong id="bot-name">${escapeHtml(bot)}</strong></p>`
    : `<label for="bot">Bot name</label>
      <input id="bot" name="bot" type="text" autocomplete="off" spellcheck="false" required maxlength="64">`;
  return `<!doctype html>
<html lang="en" data-csrf="${escapeHtml(csrfCookie)}">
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

export const PAGE_CSS = `:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; background: #f6f7f9; color: #1d2330; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 30rem; margin: 3rem auto; padding: 2rem; background: #fff; border: 1px solid #e3e6eb; border-radius: 12px; }
h1 { margin: 0 0 .5rem; font-size: 1.3rem; }
h2 { margin: 0 0 .75rem; font-size: 1.1rem; color: #1a7f37; }
.hint { color: #5b6475; font-size: .9rem; margin: 0 0 1.25rem; }
.bot { margin: 0 0 1rem; }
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
`;

export const PAGE_JS = `"use strict";
(function () {
  var form = document.getElementById("setup");
  var errorBox = document.getElementById("error");
  var saveBtn = document.getElementById("save");
  var testBtn = document.getElementById("test");
  var testResult = document.getElementById("test-result");
  var keyInput = document.getElementById("key");

  function csrfToken() {
    var name = document.documentElement.dataset.csrf || "";
    var parts = document.cookie.split(/;\\s*/);
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf("=");
      if (eq > 0 && parts[i].slice(0, eq) === name) return decodeURIComponent(parts[i].slice(eq + 1));
    }
    return "";
  }

  function showError(text) {
    errorBox.textContent = text;
    errorBox.hidden = false;
  }

  function formBody() {
    var botInput = document.getElementById("bot");
    var body = { url: document.getElementById("url").value, key: keyInput.value };
    if (botInput) body.bot = botInput.value;
    return body;
  }

  testBtn.addEventListener("click", function () {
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
        document.getElementById("done-bot").textContent = data.saved.bot;
        document.getElementById("done-host").textContent = data.saved.urlHost || "";
        document.getElementById("done").hidden = false;
      })
      .catch(function () {
        saveBtn.disabled = false;
        showError("The setup page has closed. Ask your bot for a new link.");
      });
  });
})();
`;
