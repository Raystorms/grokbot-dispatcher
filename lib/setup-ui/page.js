import { DEFAULT_CONNECTOR, setupConnectors } from "../notifiers/index.js";

/**
 * The setup page's HTML. Its stylesheet (lib/setup-ui/page-style.js) and script (lib/setup-ui/page-client.js) are
 * served from their own same-origin paths, so the CSP needs no 'unsafe-inline' (no inline script, style or style
 * attribute anywhere). No external assets.
 */

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const SEARCH_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="11" cy="11" r="6.5"></circle><path d="M16 16l4 4"></path></svg>`;
const ICON = (paths) => `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
const ICON_SETTLE = ICON(`<rect x="3" y="4" width="18" height="4" rx="1"></rect><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"></path><path d="M10 12h4"></path>`);
const ICON_REACTIVATE = ICON(`<path d="M3 12a9 9 0 1 0 3-6.7"></path><path d="M3 4v5h5"></path>`);
const BRAND = `<span class="brand-mark" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" focusable="false"><path d="M13 3L5 13.5h6L10 21l8-10.5h-6L13 3z"></path></svg></span>`;

/** The document around a page's body: the stylesheet and script, and the CSRF cookie's name for the script. */
function shell({ csrfCookie, mode, title, body }) {
  return `<!doctype html>
<html lang="en" data-csrf="${escapeHtml(csrfCookie)}" data-mode="${mode}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
${body}
<div id="announcer" class="sr-only" role="status" aria-live="polite"></div>
</body>
</html>
`;
}

/** The input for a bot's display name, filled with the one kept (if any). */
function nameInput(value) {
  return `<label for="name">Bot name</label>
      <input id="name" name="name" type="text" autocomplete="off" spellcheck="false" required maxlength="64" value="${escapeHtml(value ?? "")}">`;
}

/** What a connector's option on the page carries: its words for the key field and the hint (plain text). */
function connectorOption(notifier, selected) {
  const { label, secretLabel, secretPlaceholder, hint, savedText } = notifier.setup;
  return `<option value="${escapeHtml(notifier.type)}" data-secret-label="${escapeHtml(secretLabel)}" data-placeholder="${escapeHtml(secretPlaceholder)}" data-hint="${escapeHtml(hint)}" data-saved-text="${escapeHtml(savedText)}"${notifier.type === selected ? " selected" : ""}>${escapeHtml(label)}</option>`;
}

/** The connectors a form offers, and the one it starts on (the default when `selected` is none of them). */
function connectorWords(selected) {
  const choices = setupConnectors();
  const notifier = choices.find((n) => n.type === selected) ?? choices.find((n) => n.type === DEFAULT_CONNECTOR) ?? choices[0];
  return { choices, notifier };
}

/** The connector choice, the webhook fields and the form's buttons and messages: the same on a bot's page and in the Config tab. */
function webhookFields(selected, fixed) {
  const { choices, notifier } = connectorWords(selected);
  const options = (fixed ? choices.filter((n) => n.type === notifier.type) : choices).map((n) => connectorOption(n, notifier.type)).join("");
  return `<label for="connector">Send wakes to</label>
      <select id="connector" name="connector"${fixed ? " disabled" : ""}>${options}</select>
      <label for="url">Webhook URL</label>
      <input id="url" name="url" type="url" autocomplete="off" spellcheck="false" required placeholder="https://">
      <label for="key" id="key-label">${escapeHtml(notifier.setup.secretLabel)}</label>
      <input id="key" name="key" type="password" autocomplete="off" spellcheck="false" required placeholder="${escapeHtml(notifier.setup.secretPlaceholder)}">
      <div class="form-actions">
        <button id="test" type="button" class="btn-secondary">Send test</button>
        <button id="save" type="submit">Save</button>
      </div>
      <p id="test-result" class="test-result" role="status" hidden></p>
      <p id="error" class="error" role="alert" hidden></p>`;
}

const DONE = `<section id="done" class="done" hidden aria-live="polite">
      <h2>Saved</h2>
      <dl>
        <dt>Bot</dt><dd id="done-bot"></dd>
        <dt>Webhook host</dt><dd id="done-host"></dd>
        <dt id="done-key-label">Key</dt><dd id="done-key">key set ✓</dd>
      </dl>
      <p class="hint">This page closes itself in a few seconds. You can close the tab.</p>
    </section>`;

/** The hint under the heading: the chosen connector's words (the page swaps them when another is chosen). */
const pasteHint = (selected) => `<p id="paste-hint" class="hint">${escapeHtml(connectorWords(selected).notifier.setup.hint)}</p>`;

/**
 * The page for one setup session. `bot` (the agent ID --bot gave) is shown, under its display name `botName`
 * when it has one, and sent with the save; without it the page asks for the bot's agent ID. Either way it asks
 * for the display name (filled with the one kept). `connector` is the one chosen to begin with (`connectorFixed`: the one
 * --connector set, which the page can't change). `csrfCookie` names the cookie app.js copies into the X-CSRF-Token header. The form posts JSON from app.js; its own method/action only matter
 * without JS, and then the server refuses the form post (wrong content type), so the key never lands in a URL.
 */
export function renderPage({ bot = null, botName = null, csrfCookie, connector = null, connectorFixed = false }) {
  const botField = bot
    ? `<p class="bot">Bot <strong id="bot-name">${escapeHtml(botName ?? bot)}</strong> <span class="bot-id">${escapeHtml(bot)}</span></p>
      ${nameInput(botName)}`
    : `<label for="bot">Bot ID</label>
      <input id="bot" name="bot" type="text" autocomplete="off" spellcheck="false" required maxlength="36" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx">
      <p class="hint">The bot's Grok Bot agent ID (not a secret; your bot can tell you its own).</p>
      ${nameInput(null)}`;
  return shell({
    csrfCookie,
    mode: "setup",
    title: "grokbot-dispatcher setup",
    body: `<header class="topbar"><div class="topbar-inner"><div class="topbar-row"><p class="brand">${BRAND}grokbot-dispatcher</p></div></div></header>
<main id="main">
  <div class="card card-narrow">
    <h1>Connect your bot's webhook</h1>
    ${pasteHint(connector)}
    <form id="setup" method="post" action="/api/save" autocomplete="off">
      ${botField}
      ${webhookFields(connector, connectorFixed)}
    </form>
    ${DONE}
  </div>
</main>`,
  });
}

/**
 * The status page: three tabs. **Active Sessions** and **Settled Sessions** list the thread store's threads with
 * their live state (`GET /api/threads`), under one search box and the bot and backend filters, each row with its
 * actions (Settle / Reactivate, Take over / Hand back: `POST /api/thread-action`) and a Copy thread ID button, and a
 * checkbox for the bulk Settle / Reactivate (confirmed in a dialog); **Config** has the watcher's and every backend's
 * status, the watcher's Start / Stop / Update / Check for updates buttons (`POST /api/watcher`; Stop and Update
 * confirmed in the same dialog; on Linux, which has no tray, they stand in for it), the merge method, each bot's webhook (Set up opens the form in place, no new link) and the Remote Control
 * checkbox (`GET /api/status`, polled every 10 s). What an action did, or why it failed, shows in a toast.
 */
export function renderStatusPage({ csrfCookie, connector = null, connectorFixed = false }) {
  return shell({
    csrfCookie,
    mode: "status",
    title: "grokbot-dispatcher",
    body: `<a class="skip-link" href="#main">Skip to content</a>
<header class="topbar">
  <div class="topbar-inner">
    <div class="topbar-row">
      <p class="brand">${BRAND}grokbot-dispatcher</p>
      <div id="status-pills" class="pills" aria-label="Status"><span class="pill">Loading…</span></div>
    </div>
    <div class="tabs" role="tablist" aria-label="Sections">
      <button id="tab-active" class="tab" role="tab" type="button" data-tab="active" aria-selected="true" aria-controls="panel-sessions"><span>Active<span class="tab-long"> Sessions</span></span> <span id="count-active" class="count">–</span></button>
      <button id="tab-settled" class="tab" role="tab" type="button" data-tab="settled" aria-selected="false" aria-controls="panel-sessions" tabindex="-1"><span>Settled<span class="tab-long"> Sessions</span></span> <span id="count-settled" class="count">–</span></button>
      <button id="tab-config" class="tab" role="tab" type="button" data-tab="config" aria-selected="false" aria-controls="panel-config" tabindex="-1">Config</button>
    </div>
  </div>
</header>
<main id="main" tabindex="-1">
  <p id="closed-banner" class="error" role="alert" hidden>This page has closed. Ask your bot for a new link, or run <code>grokbot-dispatcher setup ui --open</code>.</p>

  <section id="panel-sessions" class="panel" role="tabpanel" aria-labelledby="tab-active">
    <h1 id="threads-heading" class="sr-only">Active sessions</h1>
    <div class="toolbar" role="search">
      <div class="search">
        ${SEARCH_ICON}
        <label for="thread-search" class="sr-only">Search threads by title, thread ID, branch, PR or bot</label>
        <input id="thread-search" type="search" autocomplete="off" spellcheck="false" maxlength="300" placeholder="Search title, thread ID, branch, PR #, bot…">
        <kbd aria-hidden="true">/</kbd>
      </div>
      <label for="filter-bot" class="sr-only">Bot</label>
      <select id="filter-bot"><option value="">All bots</option></select>
      <label for="filter-backend" class="sr-only">Backend</label>
      <select id="filter-backend"><option value="">All backends</option></select>
    </div>
    <p id="threads-warning" class="notice" role="status" hidden></p>
    <div class="list-head">
      <p id="threads-summary" class="summary" role="status" aria-live="polite">Loading…</p>
      <div id="bulk-bar" class="bulk-bar" role="group" aria-label="Selected threads" hidden>
        <span id="bulk-count" class="bulk-count">0 selected</span>
        <button id="bulk-settle" type="button" class="btn-small">${ICON_SETTLE}Settle selected</button>
        <button id="bulk-reactivate" type="button" class="btn-small" hidden>${ICON_REACTIVATE}Reactivate selected</button>
        <button id="bulk-clear" type="button" class="linkish">Clear</button>
      </div>
    </div>
    <div id="threads-table" class="table-wrap">
      <table class="threads">
        <thead>
          <tr>
            <th scope="col" class="col-select"><input id="select-all" type="checkbox" aria-label="Select all shown"></th>
            <th scope="col" class="col-status">Status</th>
            <th scope="col">Thread</th>
            <th scope="col" class="col-branch">Branch / PR</th>
            <th scope="col" class="col-path">Worktree</th>
            <th scope="col" class="col-when">Last activity</th>
            <th scope="col" class="col-actions"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody id="threads-body"></tbody>
      </table>
    </div>
    <div id="threads-empty" class="card empty" hidden></div>
  </section>

  <section id="panel-config" class="panel" role="tabpanel" aria-labelledby="tab-config" hidden>
    <div id="status-view" class="config-grid">
      <section class="card" aria-labelledby="h-status">
        <h2 id="h-status">Status</h2>
        <div id="status-panel" aria-live="polite"><p class="hint">Loading…</p></div>
        <div id="watcher-controls" class="watcher-controls" role="group" aria-label="Watcher" hidden>
          <div class="form-actions">
            <button id="watcher-start" type="button" class="btn-small" hidden>Start watcher</button>
            <button id="watcher-stop" type="button" class="btn-secondary btn-small" hidden>Stop watcher</button>
            <button id="watcher-update" type="button" class="btn-secondary btn-small">Update</button>
            <button id="watcher-check" type="button" class="btn-secondary btn-small">Check for updates</button>
          </div>
          <p id="watcher-result" class="test-result" role="status" hidden></p>
        </div>
      </section>
      <section class="card" aria-labelledby="h-claude">
        <h2 id="h-claude">Claude Code</h2>
        <label class="toggle-row" for="remote-control-toggle">
          <input id="remote-control-toggle" type="checkbox" role="switch">
          <span>Show Claude Code sessions at claude.ai/code (Remote Control)</span>
        </label>
        <p id="remote-control-note" class="hint">Takes effect on the next launch on the claude backend.</p>
      </section>
      <section class="card" aria-labelledby="h-merge">
        <h2 id="h-merge">Merging pull requests</h2>
        <label for="merge-method">Merge method</label>
        <select id="merge-method">
          <option value="merge">Merge commit</option>
          <option value="squash">Squash and merge</option>
          <option value="rebase">Rebase and merge</option>
        </select>
        <p class="hint">How <code>merge</code> lands a pull request when the bot passes no <code>--method</code>. A method the repository has turned off is refused, never swapped for another.</p>
      </section>
      <section class="card card-wide" aria-labelledby="h-bots">
        <h2 id="h-bots">Bots and webhooks</h2>
        <div id="status-bots"><p class="hint">Loading…</p></div>
        <div class="new-bot-row">
          <label for="new-bot-id" class="sr-only">New bot's agent ID</label>
          <input id="new-bot-id" type="text" autocomplete="off" spellcheck="false" maxlength="36" placeholder="New bot's agent ID…">
          <label for="new-bot-name" class="sr-only">New bot's name</label>
          <input id="new-bot-name" type="text" autocomplete="off" spellcheck="false" maxlength="64" placeholder="Name…">
          <button id="new-bot-setup" type="button">Set up</button>
        </div>
        <p id="new-bot-error" class="error" role="alert" hidden></p>
      </section>
      <section class="card card-wide backend-info" aria-labelledby="h-backends">
        <h2 id="h-backends">Backends</h2>
        <p class="hint">T3 Code, Claude Code and Codex are supported. Which one a bot launches on is <code>GROKBOT_DISPATCHER_BACKEND</code>, not a setting on this page.</p>
      </section>
    </div>

    <div id="setup-view" class="card card-narrow" hidden>
      <button id="back-btn" type="button" class="btn-secondary btn-small back-btn">← Back</button>
      <h2>Connect webhook</h2>
      ${pasteHint(connector)}
      <form id="setup" method="post" action="/api/save" autocomplete="off">
        <p class="bot">Bot <strong id="bot-name"></strong> <span id="bot-id" class="bot-id"></span></p>
        <input id="bot-hidden" name="bot" type="hidden">
        ${nameInput(null)}
        ${webhookFields(connector, connectorFixed)}
      </form>
      ${DONE}
    </div>
  </section>
</main>
<dialog id="confirm-dialog" class="confirm" aria-labelledby="confirm-title" aria-describedby="confirm-text">
  <h2 id="confirm-title"></h2>
  <p id="confirm-text" class="hint"></p>
  <div class="form-actions">
    <button id="confirm-cancel" type="button" class="btn-secondary">Cancel</button>
    <button id="confirm-ok" type="button">OK</button>
  </div>
</dialog>
<div id="toasts" class="toasts"></div>`,
  });
}
