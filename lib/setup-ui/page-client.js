/**
 * The setup page's script, served at `/app.js` (lib/setup-ui/server.js). Each function below is real code, so what
 * decides what the page asks for and shows (the thread search's request, a thread's row, its status, copying a
 * thread ID) is tested as it is (test/setup-ui-page.test.js); PAGE_JS is their source, joined and run on the page.
 * A function here may use only the browser's globals, its `env` argument and the other functions in
 * CLIENT_FUNCTIONS: nothing else from this module exists on the page.
 * Past 400 lines because it is one page's whole script: the setup form, the tabs, the two thread lists and the
 * Config tab share the page's state and its helpers.
 */

/** HTML-escape a value for text or a quoted attribute. */
export function esc(text) {
  return String(text ?? "").replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

/** Escaped text with its `backticked` parts as code (a backend's hint names the command to run). */
export function codeText(text) {
  return esc(text).replace(/`([^`]+)`/g, "<code>$1</code>");
}

/** An inline SVG icon (decorative: the control carrying it has its own label). */
export function icon(name, cls) {
  var paths = {
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"></rect><path d="M5 15V6a2 2 0 0 1 2-2h9"></path>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"></path>',
    terminal: '<path d="M5 7l5 5-5 5"></path><path d="M12 17h7"></path>',
    external: '<path d="M14 5h5v5"></path><path d="M19 5l-8 8"></path><path d="M18 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4"></path>',
    search: '<circle cx="11" cy="11" r="6.5"></circle><path d="M16 16l4 4"></path>',
    bolt: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6L13 3z"></path>',
    settle: '<rect x="3" y="4" width="18" height="4" rx="1"></rect><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"></path><path d="M10 12h4"></path>',
    reactivate: '<path d="M3 12a9 9 0 1 0 3-6.7"></path><path d="M3 4v5h5"></path>',
    takeover: '<circle cx="12" cy="8" r="4"></circle><path d="M4 20c1.5-4 4.5-6 8-6s6.5 2 8 6"></path>',
    handback: '<path d="M9 14l-5-5 5-5"></path><path d="M4 9h11a5 5 0 0 1 0 10h-3"></path>',
    close: '<path d="M6 6l12 12"></path><path d="M18 6L6 18"></path>',
  };
  return '<svg class="' + (cls || "icon") + '" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + (paths[name] || "") + "</svg>";
}

/**
 * A thread id short enough for a row: its own part (after the last `:`), with a backend's word prefix kept
 * (`codex-`, `claude-`) and 8 characters of the rest. The row's title attribute and Copy button have it whole.
 */
export function shortId(id) {
  var s = String(id ?? "");
  var tail = s.slice(s.lastIndexOf(":") + 1) || s;
  var m = /^([a-z]+-)(.+)$/.exec(tail);
  var prefix = m ? m[1] : "";
  var rest = m ? m[2] : tail;
  return rest.length > 12 ? prefix + rest.slice(0, 8) + "…" : tail;
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", else the date; "" for no time. */
export function relativeTime(iso, nowMs) {
  var t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return "";
  var s = Math.max(0, Math.round((nowMs - t) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  if (s < 30 * 86400) return Math.round(s / 86400) + " d ago";
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * The badge a thread's row shows: `{ label, tone }`. A move under way (`pending`, the page's own action) comes first;
 * then an Active thread the user holds, a run going and a pending question or approval; then a Settled thread is
 * "settled" (a Settled thread is never shown as taken over); then an idle thread shows how its last run ended.
 */
export function statusInfo(row) {
  var status = row && row.status;
  if (row && row.pending) return { label: row.pending, tone: "pending" };
  if (status === "taken-over" && row.state !== "settled") return { label: row.takeover === "paused" ? "stepped in" : "taken over", tone: "held" };
  if (status === "running") return { label: "running", tone: "run" };
  if (status === "waiting") return { label: "waiting", tone: "wait" };
  if (row && row.state === "settled") return { label: "settled", tone: "settled" };
  if (status === "idle") {
    var ends = {
      completed: { label: "completed", tone: "done" },
      failed: { label: "failed", tone: "fail" },
      limit: { label: "usage limit", tone: "limit" },
      interrupted: { label: "interrupted", tone: "idle" },
      cancelled: { label: "cancelled", tone: "idle" },
      rolled_back: { label: "rolled back", tone: "idle" },
    };
    return ends[row.runStatus] || { label: "idle", tone: "idle" };
  }
  return { label: "unknown", tone: "unknown" };
}

/** The PR links a row can show: https links only, labelled `#<number>` (or "PR"). */
export function prLinks(urls) {
  var out = [];
  (Array.isArray(urls) ? urls : []).forEach(function (u) {
    if (typeof u !== "string" || !/^https:\/\/[^\s"'<>]+$/i.test(u)) return;
    var m = /\/pulls?\/(\d+)(?:[/?#].*)?$/i.exec(u);
    out.push({ href: u, label: m ? "#" + m[1] : "PR" });
  });
  return out;
}

/** The `GET /api/threads` request for a tab (`active` or `settled`) and the toolbar's search and filters. */
export function threadsUrl(state, filters, limit) {
  var f = filters || {};
  var parts = ["state=" + encodeURIComponent(state)];
  var q = String(f.q || "").trim();
  if (q) parts.push("q=" + encodeURIComponent(q));
  if (f.bot) parts.push("bot=" + encodeURIComponent(f.bot));
  if (f.backend) parts.push("backend=" + encodeURIComponent(f.backend));
  if (limit) parts.push("limit=" + encodeURIComponent(limit));
  return "/api/threads?" + parts.join("&");
}

/** A copy button: copies `text` (data-copy) and says so in its tooltip. */
export function copyButtonHtml(text, label, tip, iconName) {
  return '<button type="button" class="icon-btn" data-copy="' + esc(text) + '" data-tip="' + esc(tip) + '" aria-label="' + esc(label) + '">' +
    icon(iconName, "i-copy") + icon("check", "i-done") + "</button>";
}

/**
 * The row actions: what a thread's Settle, Reactivate, Take over and Hand back buttons ask the server for
 * (`POST /api/thread-action`), their words, and what a row shows while one is under way.
 */
export function actionInfo(action) {
  return {
    settle: { verb: "Settle", doing: "settling", done: "Settled", icon: "settle" },
    unsettle: { verb: "Reactivate", doing: "reactivating", done: "Reactivated", icon: "reactivate" },
    takeover: { verb: "Take over", doing: "taking over", done: "Taken over", icon: "takeover" },
    handback: { verb: "Hand back", doing: "handing back", done: "Handed back", icon: "handback" },
  }[action] || null;
}

/** An icon button for one row action (styled and labelled as the copy buttons are). */
export function actionButtonHtml(action, threadId, label, tip, disabled) {
  var a = actionInfo(action);
  return '<button type="button" class="icon-btn icon-act act-' + esc(action) + '" data-action="' + esc(action) + '" data-thread="' + esc(threadId) + '" data-tip="' + esc(tip) + '" aria-label="' + esc(label) + '"' + (disabled ? " disabled" : "") + ">" + icon(a.icon) + "</button>";
}

/**
 * The actions a row offers, by its state: an Active thread Take over (the bot has it) or Hand back (the user has
 * it: taken over or stepped in), and Settle; a Settled one Reactivate. Settle and Reactivate need a backend that can
 * settle (`canSettle`). A row with a move under way (`pending`) has them disabled.
 */
export function rowActionsHtml(row, title) {
  var off = Boolean(row.pending);
  var bot = row.botName || row.bot;
  var out = "";
  if (row.state === "active") {
    out += row.takeover
      ? actionButtonHtml("handback", row.threadId, "Hand " + title + " back to " + bot, "Hand back to " + bot, off)
      : actionButtonHtml("takeover", row.threadId, "Take over " + title, "Take over (the bot's wakes are held)", off);
    if (row.canSettle) out += actionButtonHtml("settle", row.threadId, "Settle " + title, "Settle (stop tracking, no wake)", off);
  } else if (row.canSettle) {
    out += actionButtonHtml("unsettle", row.threadId, "Reactivate " + title, "Reactivate (back to Active)", off);
  }
  return out;
}

/** A row can be selected for a bulk Settle or Reactivate: its backend can settle and no move of it is under way. */
export function selectable(row) {
  return Boolean(row && row.canSettle && !row.pending);
}

/**
 * A settled Claude Code session's Remote Control, under its status: being turned off, off, or not turned off (with
 * why, in the tooltip). Nothing when it wasn't on.
 */
export function remoteControlSub(row) {
  var rc = row.remoteControl;
  if (!rc || (rc.state === "off" && rc.reason === "not-on")) return "";
  var label = rc.state === "pending" ? "Remote Control: turning off" : rc.state === "off" ? "Remote Control off" : rc.state === "failed" ? "Remote Control not turned off" : "";
  if (!label) return "";
  return '<span class="sub rc-' + esc(rc.state) + '"' + (rc.reason ? ' title="' + esc(rc.reason) + '"' : "") + ">" + esc(label) + "</span>";
}

/**
 * One thread's table row (a card on a narrow window). Every value is escaped; links are https or an app's own.
 * `selected`: its checkbox is ticked.
 */
export function rowHtml(row, nowMs, selected) {
  var s = statusInfo(row);
  var title = row.title || row.threadId;
  var bot = row.botName || row.bot;
  var prs = prLinks(row.prUrls);
  var when = relativeTime(row.lastActivityAt, nowMs);
  var path = row.worktreePath;
  var sub = (row.state === "settled" && row.runStatus ? '<span class="sub">last run ' + esc(statusInfo({ status: "idle", runStatus: row.runStatus }).label) + "</span>" : "") +
    (row.state === "settled" && row.note ? '<span class="sub">' + esc(row.note) + "</span>" : "") + remoteControlSub(row);
  var branch =
    (row.branch ? '<code class="mono-cell" title="' + esc(row.branch) + '">' + esc(row.branch) + "</code>" : "") +
    (prs.length ? '<div class="prs">' + prs.map(function (p) { return '<a class="pr" href="' + esc(p.href) + '" target="_blank" rel="noopener noreferrer" title="' + esc(p.href) + '">' + esc(p.label) + "</a>"; }).join("") + "</div>" : "");
  var actions =
    rowActionsHtml(row, title) +
    copyButtonHtml(row.threadId, "Copy thread ID of " + title, "Copy thread ID", "copy") +
    (row.open ? copyButtonHtml(row.open, "Copy the command that opens " + title + " live", "Copy open command", "terminal") : "") +
    (row.appLink ? '<a class="app-link" href="' + esc(row.appLink) + '" aria-label="Open ' + esc(title) + ' in app">' + icon("external") + "Open in app</a>" : "");
  var pick = selectable(row);
  return '<tr data-thread="' + esc(row.threadId) + '"' + (row.pending ? ' class="is-pending" aria-busy="true"' : selected && pick ? ' class="is-selected"' : "") + ">" +
    '<td class="c-select"><input type="checkbox" class="row-select" data-select="' + esc(row.threadId) + '" aria-label="Select ' + esc(title) + '"' + (selected && pick ? " checked" : "") + (pick ? "" : " disabled") + "></td>" +
    '<td class="c-status" data-label="Status"><span class="badge tone-' + esc(s.tone) + '"><span class="dot"></span>' + esc(s.label) + "</span>" + sub + "</td>" +
    '<td class="c-title"><div class="t-title" title="' + esc(title) + '">' + esc(title) + "</div>" +
    '<div class="t-meta"><span class="chip chip-bot" title="' + esc(row.bot) + '">' + esc(bot) + '</span><span class="chip">' + esc(row.backend) + "</span>" +
    '<code class="tid" title="' + esc(row.threadId) + '">' + esc(shortId(row.threadId)) + "</code>" +
    (path ? '<code class="tid t-path" title="' + esc(path) + '">' + esc(path) + "</code>" : "") + "</div></td>" +
    '<td class="c-branch">' + (branch || '<span class="none">—</span>') + "</td>" +
    '<td class="c-path">' + (path ? '<code class="mono-cell" title="' + esc(path) + '">' + esc(path) + "</code>" : '<span class="none">—</span>') + "</td>" +
    '<td class="c-when">' + (when ? '<time datetime="' + esc(row.lastActivityAt) + '" title="' + esc(row.lastActivityAt) + '">' + esc(when) + "</time>" : '<span class="none">—</span>') + "</td>" +
    '<td class="c-actions"><div class="actions">' + actions + "</div></td></tr>";
}

/** Say `text` to a screen reader through the page's live region. */
export function announce(doc, text) {
  var region = doc && doc.getElementById ? doc.getElementById("announcer") : null;
  if (!region) return;
  region.textContent = "";
  region.textContent = text;
}

/**
 * Copy `text` to the clipboard: `navigator.clipboard` where the page has it (127.0.0.1 and localhost are secure
 * contexts), else, or when it refuses, a hidden text area and `document.execCommand("copy")`. Resolves true only when
 * a copy really happened. Focus goes back where it was.
 */
export function copyText(text, env) {
  var doc = env.document;
  function fallback() {
    var area = null;
    var before = doc.activeElement;
    try {
      area = doc.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.setAttribute("aria-hidden", "true");
      area.className = "copy-buffer";
      doc.body.appendChild(area);
      area.select();
      return doc.execCommand("copy") === true;
    } catch (e) {
      return false;
    } finally {
      if (area && area.parentNode) area.parentNode.removeChild(area);
      if (before && typeof before.focus === "function") before.focus();
    }
  }
  var clip = env.navigator && env.navigator.clipboard;
  if (clip && typeof clip.writeText === "function") {
    var written;
    try {
      written = clip.writeText(text);
    } catch (e) {
      return Promise.resolve(fallback());
    }
    return Promise.resolve(written).then(function () { return true; }, function () { return fallback(); });
  }
  return Promise.resolve(fallback());
}

/**
 * A copy button was pressed: copy its `data-copy`, show "Copied" (or that it failed) in its tooltip and to a screen
 * reader, and put it back after a moment. When nothing could copy, the text is offered in a prompt to copy by hand.
 */
export function copyFromButton(button, env) {
  var text = button.getAttribute("data-copy") || "";
  var idle = button.getAttribute("data-tip-idle") || button.getAttribute("data-tip") || "";
  button.setAttribute("data-tip-idle", idle);
  return copyText(text, env).then(function (ok) {
    button.classList.remove("is-copied", "is-failed");
    button.classList.add(ok ? "is-copied" : "is-failed");
    button.setAttribute("data-tip", ok ? "Copied" : "Copy failed");
    announce(env.document, ok ? (/thread ID/.test(idle) ? "Thread ID copied" : "Copied") : "Copy failed");
    if (!ok && env.window && typeof env.window.prompt === "function") env.window.prompt("Copy it from here:", text);
    if (button._copyTimer) env.clearTimeout(button._copyTimer);
    button._copyTimer = env.setTimeout(function () {
      button.classList.remove("is-copied", "is-failed");
      button.setAttribute("data-tip", idle);
      button._copyTimer = null;
    }, 1600);
    return ok;
  });
}

/** `fn` run once `ms` has passed without another call. */
export function debounce(fn, ms, env) {
  var timer = null;
  return function () {
    if (timer) env.clearTimeout(timer);
    timer = env.setTimeout(function () {
      timer = null;
      fn();
    }, ms);
  };
}

/** The CSRF token the server set in the cookie the page's `data-csrf` names (sent back as X-CSRF-Token). */
export function csrfToken(doc) {
  var name = doc.documentElement.getAttribute("data-csrf") || "";
  var parts = String(doc.cookie || "").split(/;\s*/);
  for (var i = 0; i < parts.length; i++) {
    var eq = parts[i].indexOf("=");
    if (eq > 0 && parts[i].slice(0, eq) === name) return decodeURIComponent(parts[i].slice(eq + 1));
  }
  return "";
}

/** POST JSON with the session's CSRF token; resolves the answer's JSON (an error object for a non-JSON answer). */
export function postJson(env, url, body) {
  return env.fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken(env.document) },
    body: JSON.stringify(body),
  }).then(function (res) {
    return res.json().catch(function () { return { ok: false, error: "Unexpected answer (HTTP " + res.status + ")" }; });
  });
}

/**
 * The words a connector's option carries (server-rendered, lib/setup-ui/page.js): the key field's label and
 * placeholder, the hint under the heading and what a save says it kept. `null` for no option (a page without a choice).
 */
export function connectorTexts(option) {
  if (!option || typeof option.getAttribute !== "function") return null;
  return {
    secretLabel: option.getAttribute("data-secret-label") || "",
    placeholder: option.getAttribute("data-placeholder") || "",
    hint: option.getAttribute("data-hint") || "",
    savedText: option.getAttribute("data-saved-text") || "",
  };
}

/**
 * The webhook form (a bot's own page, and the Config tab's Set up). Its handlers are added once; `open(botId,
 * botName)` points it at another bot and drops what an earlier test or save would still show.
 */
export function initSetupMode(env) {
  var doc = env.document;
  var form = doc.getElementById("setup");
  if (!form) return { open: function () {} };
  var errorBox = doc.getElementById("error");
  var saveBtn = doc.getElementById("save");
  var testBtn = doc.getElementById("test");
  var testResult = doc.getElementById("test-result");
  var keyInput = doc.getElementById("key");
  var connectorSelect = doc.getElementById("connector");
  // The option the page starts on (the default, or the one --connector fixed): what a bot with no connector of its own gets.
  var defaultConnectorIndex = connectorSelect && connectorSelect.selectedIndex >= 0 ? connectorSelect.selectedIndex : 0;
  var closedText = "The setup page has closed. Ask your bot for a new link.";
  // `bot` is bumped on each switch to another bot: a test or save answer that comes back after one is dropped.
  // `test` is bumped on each test: an older test's answer is dropped. A test never drops a save's answer.
  var epoch = { bot: 0, test: 0 };

  function showError(text) {
    errorBox.textContent = text;
    errorBox.hidden = false;
  }

  function showTest(text, ok) {
    testResult.textContent = text;
    testResult.className = "test-result " + (ok ? "ok" : "fail");
    testResult.hidden = false;
  }

  /** The option for connector `value` (the chosen one without it), or null. */
  function connectorOption(value) {
    var options = connectorSelect && connectorSelect.options;
    if (!options) return null;
    if (!value) return connectorSelect.selectedIndex >= 0 ? options[connectorSelect.selectedIndex] : null;
    for (var i = 0; i < options.length; i++) if (options[i].value === value) return options[i];
    return null;
  }

  /** Show the chosen connector's words for the key field and the hint. */
  function applyConnector() {
    var texts = connectorTexts(connectorOption());
    if (!texts) return;
    doc.getElementById("key-label").textContent = texts.secretLabel;
    keyInput.setAttribute("placeholder", texts.placeholder);
    doc.getElementById("paste-hint").textContent = texts.hint;
  }

  if (connectorSelect && connectorSelect.addEventListener) {
    // A secret pasted for one connector is not kept for another.
    connectorSelect.addEventListener("change", function () {
      epoch.test++;
      testBtn.disabled = false;
      keyInput.value = "";
      testResult.hidden = true;
      errorBox.hidden = true;
      applyConnector();
    });
  }

  function formBody() {
    var botInput = doc.getElementById("bot");
    var botHidden = doc.getElementById("bot-hidden");
    var nameField = doc.getElementById("name");
    var body = { url: doc.getElementById("url").value, key: keyInput.value };
    if (nameField) body.name = nameField.value;
    if (connectorSelect && connectorSelect.value) body.connector = connectorSelect.value;
    if (botInput) body.bot = botInput.value;
    else if (botHidden && botHidden.value) body.bot = botHidden.value;
    return body;
  }

  testBtn.addEventListener("click", function () {
    var mine = { bot: epoch.bot, test: ++epoch.test };
    var current = function () { return epoch.bot === mine.bot && epoch.test === mine.test; };
    testResult.hidden = true;
    errorBox.hidden = true;
    testBtn.disabled = true;
    postJson(env, "/api/send-test", formBody())
      .then(function (data) {
        if (!current()) return;
        testBtn.disabled = false;
        if (!data || !data.ok) return showTest((data && data.error) || "Could not send test", false);
        showTest(data.tested.message, data.tested.ok);
      })
      .catch(function () {
        if (!current()) return;
        testBtn.disabled = false;
        showTest(closedText, false);
      });
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var mine = epoch.bot;
    errorBox.hidden = true;
    testResult.hidden = true;
    saveBtn.disabled = true;
    var body = formBody();
    postJson(env, "/api/save", body)
      .then(function (data) {
        if (epoch.bot !== mine) return;
        if (!data || !data.ok) {
          saveBtn.disabled = false;
          return showError((data && data.error) || "Could not save");
        }
        keyInput.value = "";
        form.hidden = true;
        doc.getElementById("done-bot").textContent = (data.saved.name ? data.saved.name + " · " : "") + data.saved.bot;
        doc.getElementById("done-host").textContent = data.saved.urlHost || "";
        var kept = connectorTexts(connectorOption(body.connector));
        if (kept && kept.savedText) {
          doc.getElementById("done-key-label").textContent = kept.secretLabel;
          doc.getElementById("done-key").textContent = kept.savedText;
        }
        doc.getElementById("done").hidden = false;
      })
      .catch(function () {
        if (epoch.bot !== mine) return;
        saveBtn.disabled = false;
        showError(closedText);
      });
  });

  return {
    open: function (botId, botName, connector) {
      epoch.bot++;
      // Every bot starts on its own connector, or the default: never the one the last bot left selected.
      if (connectorSelect && connectorSelect.options) {
        connectorSelect.selectedIndex = defaultConnectorIndex;
        for (var i = 0; i < connectorSelect.options.length; i++) {
          if (connector && connectorSelect.options[i].value === connector) connectorSelect.selectedIndex = i;
        }
        applyConnector();
      }
      doc.getElementById("bot-name").textContent = botName || botId;
      doc.getElementById("bot-id").textContent = botName ? botId : "";
      doc.getElementById("bot-hidden").value = botId;
      doc.getElementById("name").value = botName || "";
      doc.getElementById("url").value = "";
      keyInput.value = "";
      doc.getElementById("done").hidden = true;
      form.hidden = false;
      errorBox.hidden = true;
      testResult.hidden = true;
      testBtn.disabled = false;
      saveBtn.disabled = false;
    },
  };
}

/**
 * What a finished row action says: how many threads it did, how many of those the backend had deleted or archived
 * already (a Settle of those is done in the store alone), and each one that failed with why (its title when the page
 * has it). Some done and some failed is one message, an error: "15 settled, 2 already deleted, 1 already archived, 1
 * failed: <why>". `{ ok, error }`:
 * the text of each toast (either may be "").
 */
export function actionOutcome(action, data, titleOf) {
  var a = actionInfo(action);
  var results = (data && data.results) || [];
  var failed = results.filter(function (r) { return !r.ok; });
  var passed = results.filter(function (r) { return r.ok; });
  var gone = passed.filter(function (r) { return r.alreadyDeleted; }).length;
  var archived = passed.filter(function (r) { return r.alreadyArchived && !r.alreadyDeleted; }).length;
  var done = passed.length;
  var fresh = done - gone - archived;
  var counts = [];
  if (fresh) counts.push(fresh + " " + a.done.toLowerCase());
  if (gone) counts.push(gone + " already deleted");
  if (archived) counts.push(archived + " already archived");
  var why = failed.slice(0, 3).map(function (r) { return r.error || "failed"; }).filter(function (x, i, all) { return all.indexOf(x) === i; }).join(" · ");
  var only = function (list) { return list.length === 1 ? (titleOf(list[0].threadId) || "1 thread") : list.length + " threads"; };
  var tail = action === "settle" ? ": the watcher stops tracking " + (done === 1 ? "it" : "them") + ", no wake sent." : ".";
  var ok = "";
  var error = "";
  if (failed.length && done) error = counts.join(", ") + ", " + failed.length + " failed: " + why;
  else if (failed.length) error = "Could not " + a.verb.toLowerCase() + " " + only(failed) + ": " + why;
  else if (done === 1 && fresh) ok = a.done + " " + only(passed) + tail;
  else if (done === 1) ok = only(passed) + " was already " + (gone ? "deleted" : "archived") + ": it is settled, no wake sent.";
  else if (done && fresh === done) ok = a.done + " " + done + " threads" + tail;
  else if (done) ok = counts.join(", ") + tail;
  return { ok: ok, error: error };
}

/**
 * The Config tab's lines about this install's checkout (`watcherControl.install`): its HEAD and branch, and how far
 * origin/main is ahead as of the last fetch (local refs: the page never fetches on its own; Check for updates does).
 */
export function installRowsHtml(install, nowMs) {
  if (!install) return "";
  if (!install.git) return "<dt>Installed</dt><dd>not a git checkout (Update needs one)</dd>";
  var head = install.head ? '<code title="' + esc(install.head) + '">' + esc(String(install.head).slice(0, 7)) + "</code>" : "unknown";
  var out = "<dt>Installed</dt><dd>" + head + (install.branch ? " on " + esc(install.branch) : " (no branch)") + "</dd>";
  var when = install.fetchedAt ? "checked " + relativeTime(install.fetchedAt, nowMs) : "as of the last fetch";
  var news;
  if (install.behind == null) news = "unknown (no origin/main)";
  else if (install.behind > 0) news = '<strong>' + esc(install.behind) + " newer commit" + (install.behind === 1 ? "" : "s") + "</strong> on origin/main";
  else news = "none on origin/main";
  return out + "<dt>Updates</dt><dd>" + news + ' <span class="hint-inline">(' + esc(when) + ")</span></dd>";
}

/**
 * Which watcher buttons the Config tab shows: Start while the watcher is stopped, Stop while it runs, Update and
 * Check for updates always; every one off while an action runs (`busy`: this page's own, or the server's).
 */
export function watcherButtons(watcher, control, busy) {
  var running = Boolean(watcher && watcher.running);
  var doing = busy || (control && control.busy) || null;
  return { start: !running, stop: running, update: true, check: true, disabled: Boolean(doing), busy: doing };
}

/** What each watcher button says while it runs, and the confirm dialog Stop and Update ask first (null: none). */
export function watcherActionInfo(action) {
  return {
    start: { doing: "Starting the watcher…", confirm: null },
    stop: {
      doing: "Stopping the watcher…",
      confirm: {
        title: "Stop the watcher?",
        text: "Bots get no wakes while it is stopped. Start here, or the next thread command a bot runs, starts it again. This page stays open.",
        ok: "Stop watcher",
      },
    },
    update: {
      doing: "Updating: fetching origin, then restarting the watcher…",
      confirm: {
        title: "Update this install?",
        text: "Fast-forwards this install to origin/main and restarts the watcher on the new code. Nothing changes when there are uncommitted changes, main has diverged from origin/main, or a thread that isn't settled holds this checkout.",
        ok: "Update",
      },
    },
    check: { doing: "Fetching origin…", confirm: null },
  }[action] || null;
}

/**
 * What a watcher action's answer says: `{ text, ok }`. A refusal or failure is not ok, with its full reason when the
 * server gave one; an update that moved the code says this page still runs the code it started with.
 */
export function watcherOutcome(data) {
  if (!data || !data.ok) return { text: (data && data.error) || "The watcher action failed", ok: false };
  var bad = data.state === "refused" || data.state === "failed";
  var text = data.message || data.state || "";
  if (bad && data.detail && data.detail !== data.message) text += " (" + data.detail + ")";
  if (data.action === "update" && (data.state === "updated" || data.state === "restarted") && data.from && data.to && data.from !== data.to) {
    text += " This page keeps the code it started with until it closes.";
  }
  return { text: text, ok: !bad };
}

/** The status page: the header's status, the Active Sessions / Settled Sessions / Config tabs and their contents. */
export function initStatusMode(env, setupForm) {
  var doc = env.document;
  var win = env.window;
  var byId = function (id) { return doc.getElementById(id); };
  var TABS = ["active", "settled", "config"];
  var PAGE_LIMIT = 200;
  var POLL_MS = 10000;
  var view = { tab: "active", q: "", bot: "", backend: "" };
  var seq = 0;
  var controller = null;
  var facetsKey = "";
  var failures = 0;
  var tabs = TABS.map(function (t) { return byId("tab-" + t); });
  var sessionsPanel = byId("panel-sessions");
  var configPanel = byId("panel-config");
  var search = byId("thread-search");
  var botSelect = byId("filter-bot");
  var backendSelect = byId("filter-backend");
  var tbody = byId("threads-body");
  var tableWrap = byId("threads-table");
  var emptyBox = byId("threads-empty");
  var summary = byId("threads-summary");
  var warnBox = byId("threads-warning");
  var closedBanner = byId("closed-banner");
  var selectAll = byId("select-all");
  var bulkBar = byId("bulk-bar");
  var bulkCount = byId("bulk-count");
  var bulkSettle = byId("bulk-settle");
  var bulkReactivate = byId("bulk-reactivate");
  var toastBox = byId("toasts");
  /** The last threads answer shown (its rows are drawn again when the selection or an action changes them). */
  var lastAnswer = null;
  /** Thread ids ticked for a bulk action (the rows of the tab shown only). */
  var selected = {};
  /** threadId -> { action, doing, until }: the page's own action on it, shown until the list catches up. */
  var acting = {};
  var ACT_SHOW_MS = 20000;
  var toasts = [];
  var toastSeq = 0;

  // The server is taken for closed after two failed requests in a row (one may be a blip), and the page keeps
  // asking: the first answer that comes back takes the banner away again.
  function requestFailed() {
    failures++;
    if (failures >= 2) closedBanner.hidden = false;
  }

  function requestAnswered() {
    failures = 0;
    closedBanner.hidden = true;
  }

  // ── Tabs ──
  function selectTab(name, focus) {
    if (TABS.indexOf(name) === -1) name = "active";
    var changed = view.tab !== name;
    view.tab = name;
    tabs.forEach(function (b) {
      var on = b.getAttribute("data-tab") === name;
      b.setAttribute("aria-selected", on ? "true" : "false");
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    });
    var sessions = name !== "config";
    sessionsPanel.hidden = !sessions;
    configPanel.hidden = sessions;
    if (win.location.hash !== "#" + name && win.history && win.history.replaceState) win.history.replaceState(null, "", "#" + name);
    doc.title = (name === "active" ? "Active Sessions" : name === "settled" ? "Settled Sessions" : "Config") + " · grokbot-dispatcher";
    if (!sessions) return;
    sessionsPanel.setAttribute("aria-labelledby", "tab-" + name);
    byId("threads-heading").textContent = name === "active" ? "Active sessions" : "Settled sessions";
    if (changed) {
      tbody.innerHTML = "";
      summary.textContent = "Loading…";
      lastAnswer = null;
      clearSelection();
    }
    refreshThreads();
  }

  tabs.forEach(function (b) {
    b.addEventListener("click", function () { selectTab(b.getAttribute("data-tab"), false); });
    b.addEventListener("keydown", function (e) {
      var i = TABS.indexOf(view.tab);
      var next = e.key === "ArrowRight" ? (i + 1) % TABS.length : e.key === "ArrowLeft" ? (i + TABS.length - 1) % TABS.length : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : -1;
      if (next === -1) return;
      e.preventDefault();
      selectTab(TABS[next], true);
    });
  });
  win.addEventListener("hashchange", function () { selectTab(win.location.hash.slice(1), false); });

  // ── Thread lists ──
  function fillSelect(select, items, allLabel) {
    var current = select.value;
    select.innerHTML = '<option value="">' + esc(allLabel) + "</option>" + items.map(function (it) {
      return '<option value="' + esc(it.value) + '">' + esc(it.label) + "</option>";
    }).join("");
    select.value = items.some(function (it) { return it.value === current; }) ? current : "";
  }

  function renderFacets(facets) {
    var key = JSON.stringify(facets || {});
    if (key === facetsKey) return;
    facetsKey = key;
    fillSelect(botSelect, ((facets && facets.bots) || []).map(function (b) { return { value: b.bot, label: b.botName || b.bot }; }), "All bots");
    fillSelect(backendSelect, ((facets && facets.backends) || []).map(function (b) { return { value: b, label: b }; }), "All backends");
    // A choice that is gone from its list (the store no longer has it) is dropped from the request too.
    if (view.bot !== botSelect.value || view.backend !== backendSelect.value) {
      view.bot = botSelect.value;
      view.backend = backendSelect.value;
      refreshThreads();
    }
  }

  function filtered() {
    return Boolean(String(view.q).trim() || view.bot || view.backend);
  }

  /**
   * The rows to draw: the answer's, each with the page's own action on it while the list hasn't caught up (`acting`:
   * dropped once the server shows the move under way or done, the takeover changed, or after ACT_SHOW_MS).
   */
  function liveRows(rows) {
    var nowMs = env.now();
    return rows.map(function (r) {
      var a = acting[r.threadId];
      if (!a) return r;
      var caughtUp = r.pending || nowMs > a.until ||
        (a.action === "takeover" && r.takeover) || (a.action === "handback" && !r.takeover) ||
        (a.action === "settle" && r.state === "settled") || (a.action === "unsettle" && r.state === "active");
      if (caughtUp) {
        delete acting[r.threadId];
        return r;
      }
      var out = {};
      for (var k in r) out[k] = r[k];
      out.pending = a.doing;
      return out;
    });
  }

  /** Where the keyboard is in the rows: the control's thread and what it is, to find it again after a redraw. */
  function focusMark() {
    var el = doc.activeElement;
    if (!el || !tbody.contains(el) || !el.getAttribute) return null;
    return { thread: el.getAttribute("data-thread") || el.getAttribute("data-select"), action: el.getAttribute("data-action"), select: Boolean(el.getAttribute("data-select")) };
  }

  /** Put the keyboard back where focusMark found it; a control gone (its row moved) leaves it on the next row's checkbox. */
  function restoreFocus(mark, ids) {
    if (!mark || !tbody.querySelector) return;
    var q = function (sel) { try { return tbody.querySelector(sel); } catch (e) { return null; } };
    var at = mark.select ? q('[data-select="' + mark.thread + '"]') : mark.action ? q('[data-action="' + mark.action + '"][data-thread="' + mark.thread + '"]') : null;
    if (at && !at.disabled) return at.focus();
    var i = ids.indexOf(mark.thread);
    var next = q('[data-select="' + (ids[i + 1] || ids[i - 1] || ids[0] || "") + '"]');
    if (next) next.focus();
    else if (selectAll && !selectAll.disabled) selectAll.focus();
  }

  /** Draw the rows of the last answer again (selection and the page's own actions), keeping the keyboard where it was. */
  function drawRows() {
    if (!lastAnswer) return;
    var rows = liveRows(lastAnswer.threads || []);
    var nowMs = env.now();
    var mark = focusMark();
    for (var id in selected) if (!rows.some(function (r) { return r.threadId === id && selectable(r); })) delete selected[id];
    tbody.innerHTML = rows.map(function (r) { return rowHtml(r, nowMs, Boolean(selected[r.threadId])); }).join("");
    restoreFocus(mark, rows.map(function (r) { return r.threadId; }));
    var pickable = rows.filter(selectable).length;
    var count = Object.keys(selected).length;
    selectAll.disabled = pickable === 0;
    selectAll.checked = pickable > 0 && count === pickable;
    selectAll.indeterminate = count > 0 && count < pickable;
    selectAll.setAttribute("aria-label", "Select all " + pickable + " shown");
    bulkBar.hidden = count === 0;
    bulkCount.textContent = count + " selected";
    bulkSettle.hidden = view.tab !== "active";
    bulkReactivate.hidden = view.tab !== "settled";
  }

  function clearSelection() {
    selected = {};
    drawRows();
  }

  /** Show a threads answer; `countsOnly` keeps the rows as they are (a poll that found them in use). */
  function renderThreads(data, tab, countsOnly) {
    byId("count-active").textContent = String(data.counts.active);
    byId("count-settled").textContent = String(data.counts.settled);
    renderFacets(data.facets);
    if (countsOnly) return;
    var noun = tab === "active" ? "active" : "settled";
    var rows = data.threads || [];
    lastAnswer = data;
    drawRows();
    tableWrap.hidden = rows.length === 0;
    emptyBox.hidden = rows.length !== 0;
    if (!rows.length) {
      emptyBox.innerHTML = filtered()
        ? "<strong>No " + noun + ' sessions match.</strong><button type="button" class="linkish" data-action="clear-filters">Clear the search and filters</button>'
        : "<strong>No " + noun + " sessions.</strong>" + (tab === "active" ? "Threads and sessions your bots launch show up here, on every backend." : "Threads your bots are done with move here, kept so a bot can reuse them.");
    }
    var shown = rows.length;
    summary.textContent = data.total > shown
      ? "Showing the " + shown + " most recent of " + data.total + " " + noun + " sessions. Search to find older ones."
      : shown + " " + noun + " session" + (shown === 1 ? "" : "s") + (filtered() ? " match" + (shown === 1 ? "es" : "") : "");
    if (data.warnings && data.warnings.length) {
      warnBox.textContent = "Live status is missing for some threads: " + data.warnings.join(" · ");
      warnBox.hidden = false;
    } else {
      warnBox.hidden = true;
    }
  }

  /** The rows are in use: the keyboard is in them, or a copy button still shows "Copied". A poll doesn't redraw them then. */
  function rowsInUse() {
    return tbody.contains(doc.activeElement) || Boolean(tbody.querySelector(".is-copied, .is-failed"));
  }

  function refreshThreads(fromPoll) {
    if (view.tab === "config") return;
    if (fromPoll && rowsInUse()) return;
    var mine = ++seq;
    var tab = view.tab;
    if (controller) controller.abort();
    controller = typeof AbortController === "function" ? new AbortController() : null;
    env.fetch(threadsUrl(tab, view, PAGE_LIMIT), { credentials: "same-origin", headers: { Accept: "application/json" }, signal: controller ? controller.signal : undefined })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        requestAnswered();
        if (mine !== seq) return;
        if (!data || !data.ok) {
          summary.textContent = (data && data.error) || "Could not load the threads.";
          return;
        }
        // Checked again when the answer is in: the keyboard may have moved into the rows meanwhile.
        renderThreads(data, tab, fromPoll && rowsInUse());
      })
      .catch(function (e) {
        if (e && e.name === "AbortError") return;
        requestFailed();
      });
  }

  var searchSoon = debounce(function () {
    view.q = search.value;
    refreshThreads();
  }, 200, env);
  search.addEventListener("input", searchSoon);
  search.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && search.value) {
      e.preventDefault();
      search.value = "";
      view.q = "";
      refreshThreads();
    }
  });
  botSelect.addEventListener("change", function () { view.bot = botSelect.value; clearSelection(); refreshThreads(); });
  backendSelect.addEventListener("change", function () { view.backend = backendSelect.value; clearSelection(); refreshThreads(); });
  emptyBox.addEventListener("click", function (e) {
    if (!e.target.closest || !e.target.closest('[data-action="clear-filters"]')) return;
    search.value = "";
    botSelect.value = "";
    backendSelect.value = "";
    view.q = view.bot = view.backend = "";
    refreshThreads();
    search.focus();
  });
  tbody.addEventListener("click", function (e) {
    var btn = e.target.closest ? e.target.closest("[data-copy]") : null;
    if (btn) return copyFromButton(btn, env);
    var act = e.target.closest ? e.target.closest("[data-action]") : null;
    if (act && !act.disabled) runAction(act.getAttribute("data-action"), [act.getAttribute("data-thread")]);
  });
  tbody.addEventListener("change", function (e) {
    var box = e.target;
    var id = box && box.getAttribute ? box.getAttribute("data-select") : null;
    if (!id) return;
    if (box.checked) selected[id] = true;
    else delete selected[id];
    drawRows();
  });
  selectAll.addEventListener("change", function () {
    selected = {};
    if (selectAll.checked && lastAnswer) liveRows(lastAnswer.threads || []).filter(selectable).forEach(function (r) { selected[r.threadId] = true; });
    drawRows();
    announce(doc, Object.keys(selected).length + " selected");
  });
  byId("bulk-clear").addEventListener("click", function () {
    clearSelection();
    selectAll.focus();
  });
  bulkSettle.addEventListener("click", function () { bulkAction("settle", bulkSettle); });
  bulkReactivate.addEventListener("click", function () { bulkAction("unsettle", bulkReactivate); });

  // ── Row actions ──
  function titleOf(id) {
    var row = lastAnswer && (lastAnswer.threads || []).filter(function (r) { return r.threadId === id; })[0];
    return row ? row.title || row.threadId : "";
  }

  function drawToasts() {
    toastBox.innerHTML = toasts.map(function (t) {
      return '<div class="toast toast-' + esc(t.tone) + '" role="' + (t.tone === "error" ? "alert" : "status") + '"><span>' + esc(t.text) + "</span>" +
        '<button type="button" class="icon-btn toast-close" data-toast="' + t.id + '" aria-label="Dismiss">' + icon("close") + "</button></div>";
    }).join("");
  }

  /** A short message in the corner (an error stays longer), also said to a screen reader. */
  function toast(text, tone) {
    var id = ++toastSeq;
    toasts.push({ id: id, text: text, tone: tone });
    if (toasts.length > 4) toasts.shift();
    drawToasts();
    if (tone !== "error") announce(doc, text);
    env.setTimeout(function () {
      toasts = toasts.filter(function (t) { return t.id !== id; });
      drawToasts();
    }, tone === "error" ? 12000 : 5000);
  }

  toastBox.addEventListener("click", function (e) {
    var btn = e.target.closest ? e.target.closest("[data-toast]") : null;
    if (!btn) return;
    var id = Number(btn.getAttribute("data-toast"));
    toasts = toasts.filter(function (t) { return t.id !== id; });
    drawToasts();
  });

  /**
   * Run one row action on `ids`: each row shows it under way at once (its buttons off), the server runs it as the
   * CLI does, then a toast says what was done and what failed (that row back as it was), and the list is read again.
   */
  function runAction(action, ids) {
    var a = actionInfo(action);
    if (!a || !ids.length) return Promise.resolve();
    var until = env.now() + ACT_SHOW_MS;
    ids.forEach(function (id) { acting[id] = { action: action, doing: a.doing, until: until }; delete selected[id]; });
    drawRows();
    return postJson(env, "/api/thread-action", { action: action, threadIds: ids })
      .then(function (data) {
        requestAnswered();
        if (!data || !data.ok) {
          ids.forEach(function (id) { delete acting[id]; });
          drawRows();
          return toast((data && data.error) || "Could not " + a.verb.toLowerCase(), "error");
        }
        data.results.forEach(function (r) { if (!r.ok) delete acting[r.threadId]; });
        var said = actionOutcome(action, data, titleOf);
        if (said.ok) toast(said.ok, "ok");
        if (said.error) toast(said.error, "error");
        drawRows();
        // A thread the backend had deleted or archived is moved in the store at once: read the list now, so it changes tab.
        if ((data.results || []).some(function (r) { return r.alreadyDeleted || r.alreadyArchived; })) refreshThreads();
        // The watcher moves a settled thread on its next look: read the list again soon, and once more after.
        env.setTimeout(function () { refreshThreads(); }, 1200);
        env.setTimeout(function () { refreshThreads(); }, 5000);
      })
      .catch(function () {
        ids.forEach(function (id) { delete acting[id]; });
        drawRows();
        requestFailed();
        toast("Could not " + a.verb.toLowerCase() + ": the page has closed. Ask your bot for a new link.", "error");
      });
  }

  /** The confirm dialog for a bulk action; resolves true for its OK button, false for Cancel or Escape. */
  var confirmDialog = byId("confirm-dialog");
  var confirmResolve = null;
  var confirmReturn = null;
  function confirmBox(title, text, okLabel, from) {
    if (!confirmDialog || typeof confirmDialog.showModal !== "function") {
      return Promise.resolve(typeof win.confirm === "function" ? win.confirm(title + "\n\n" + text) : false);
    }
    byId("confirm-title").textContent = title;
    byId("confirm-text").textContent = text;
    byId("confirm-ok").textContent = okLabel;
    confirmReturn = from || null;
    return new Promise(function (resolve) {
      confirmResolve = resolve;
      confirmDialog.showModal();
      // Cancel first: Enter on a dialog that just opened never settles a whole list by accident.
      byId("confirm-cancel").focus();
    });
  }
  function closeConfirm(answer) {
    var resolve = confirmResolve;
    confirmResolve = null;
    if (confirmDialog && confirmDialog.open && typeof confirmDialog.close === "function") confirmDialog.close();
    if (confirmReturn && typeof confirmReturn.focus === "function") confirmReturn.focus();
    confirmReturn = null;
    if (resolve) resolve(answer);
  }
  if (confirmDialog) {
    byId("confirm-ok").addEventListener("click", function () { closeConfirm(true); });
    byId("confirm-cancel").addEventListener("click", function () { closeConfirm(false); });
    confirmDialog.addEventListener("cancel", function (e) { e.preventDefault(); closeConfirm(false); });
  }

  /** The bulk bar's Settle / Reactivate: the selected rows, after the user confirms. */
  function bulkAction(action, from) {
    var ids = Object.keys(selected);
    if (!ids.length) return Promise.resolve(false);
    var n = ids.length === 1 ? "1 thread" : ids.length + " threads";
    var text = action === "settle"
      ? ids.length === 1
        ? "The watcher stops tracking it and no bot is woken. Its worktree is kept, and a takeover of it ends. Reactivate brings it back."
        : "The watcher stops tracking them and no bot is woken. Their worktrees are kept, and a takeover of any of them ends. Reactivate brings them back."
      : ids.length === 1 ? "It moves back to Active Sessions and the watcher tracks it again." : "They move back to Active Sessions and the watcher tracks them again.";
    return confirmBox((action === "settle" ? "Settle " : "Reactivate ") + n + "?", text, action === "settle" ? "Settle " + n : "Reactivate " + n, from).then(function (yes) {
      if (!yes) return false;
      return runAction(action, ids).then(function () { return true; });
    });
  }
  doc.addEventListener("keydown", function (e) {
    var t = e.target;
    var typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
    if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey && view.tab !== "config") {
      e.preventDefault();
      search.focus();
    }
  });

  // ── Status and Config ──
  var statusPanel = byId("status-panel");
  var pills = byId("status-pills");
  var statusBots = byId("status-bots");
  var statusView = byId("status-view");
  var setupView = byId("setup-view");
  var rcToggle = byId("remote-control-toggle");
  var rcNote = byId("remote-control-note");
  var rcDefaultNote = rcNote.textContent;
  var rcBusy = false;

  var STATE_TEXT = { ready: "ready", "not-installed": "not installed", "needs-login": "needs login", unreachable: "unreachable" };
  var STATE_DOT = { ready: "dot-ok", "needs-login": "dot-warn", unreachable: "dot-bad", "not-installed": "dot-off" };

  function renderStatus(s) {
    var w = s.watcher || {};
    var backends = s.backends || [];
    var wDot = w.running ? "dot-ok" : "dot-off";
    var wText = w.running ? "running" + (w.trackedThreads != null ? " · " + w.trackedThreads + " thread" + (w.trackedThreads === 1 ? "" : "s") : "") : (w.reason || "stopped");
    pills.innerHTML =
      '<span class="pill"><span class="dot ' + wDot + '"></span>Watcher ' + esc(w.running ? "running" : "stopped") + "</span>" +
      backends.map(function (b) {
        var text = STATE_TEXT[b.state] || b.state;
        return '<span class="pill" title="' + esc(b.label + ": " + text + (b.hint ? ". " + b.hint : "")) + '"><span class="dot ' + (STATE_DOT[b.state] || "dot-off") + '"></span>' +
          esc(b.label) + (b.state === "ready" ? "" : ' <span class="pill-state">' + esc(text) + "</span>") + "</span>";
      }).join("");
    var control = s.watcherControl || null;
    statusPanel.innerHTML =
      '<dl class="kv"><dt>Watcher</dt><dd><span class="dot ' + wDot + '"></span>' + esc(wText) + "</dd>" +
      (w.running && w.pid ? "<dt>Watcher pid</dt><dd>" + esc(w.pid) + "</dd>" : "") +
      (control && control.ownWatcher === false ? "<dt>Runs from</dt><dd>another checkout: Update here leaves it running</dd>" : "") +
      (w.lastError ? '<dt>Last error</dt><dd class="bot-row-error">' + esc(w.lastError) + "</dd>" : "") +
      (control ? installRowsHtml(control.install, env.now()) : "") + "</dl>" +
      '<ul class="backend-list">' + backends.map(function (b) {
        return '<li class="backend-row"><span class="dot ' + (STATE_DOT[b.state] || "dot-off") + '"></span><div class="backend-main"><div class="backend-name">' + esc(b.label) +
          (s.selected === b.backend ? ' <span class="chip">launches here</span>' : "") + ' <span class="backend-state state-' + esc(b.state) + '">' + esc(STATE_TEXT[b.state] || b.state) + "</span>" +
          (b.detail ? ' <span class="backend-detail">' + codeText(b.detail) + "</span>" : "") + "</div>" +
          (b.hint ? '<div class="backend-hint">' + codeText(b.hint) + "</div>" : "") + "</div></li>";
      }).join("") + "</ul>";
    lastStatus = s;
    drawWatcherButtons();
  }

  // ── Watcher buttons (on Linux, which has no tray, these are the tray's Stop and Update) ──
  var wBox = byId("watcher-controls");
  var wButtons = { start: byId("watcher-start"), stop: byId("watcher-stop"), update: byId("watcher-update"), check: byId("watcher-check") };
  var wResult = byId("watcher-result");
  var watcherBusy = null;
  var lastStatus = null;

  function drawWatcherButtons() {
    if (!wBox || !lastStatus) return;
    var b = watcherButtons(lastStatus.watcher, lastStatus.watcherControl, watcherBusy);
    wBox.hidden = !lastStatus.watcherControl;
    ["start", "stop", "update", "check"].forEach(function (k) {
      wButtons[k].hidden = !b[k];
      wButtons[k].disabled = b.disabled;
    });
    wBox.setAttribute("aria-busy", b.busy ? "true" : "false");
  }

  function showWatcherResult(text, tone) {
    wResult.textContent = text;
    wResult.className = "test-result " + tone;
    wResult.hidden = false;
  }

  /** One watcher button: Stop and Update ask first; the answer (or why it refused) shows under the buttons. */
  function runWatcherAction(action, from) {
    var info = watcherActionInfo(action);
    if (!info || watcherBusy) return Promise.resolve(false);
    var ask = info.confirm ? confirmBox(info.confirm.title, info.confirm.text, info.confirm.ok, from) : Promise.resolve(true);
    return ask.then(function (yes) {
      if (!yes) return false;
      watcherBusy = action;
      drawWatcherButtons();
      showWatcherResult(info.doing, "pending");
      announce(doc, info.doing);
      return postJson(env, "/api/watcher", { action: action })
        .then(function (data) {
          requestAnswered();
          var said = watcherOutcome(data);
          showWatcherResult(said.text, said.ok ? "ok" : "fail");
          if (said.ok) announce(doc, said.text);
          return true;
        })
        .catch(function () {
          requestFailed();
          showWatcherResult("The page has closed. Ask your bot for a new link, or run grokbot-dispatcher setup ui --open.", "fail");
          return false;
        })
        .then(function (done) {
          watcherBusy = null;
          drawWatcherButtons();
          pollStatus();
          return done;
        });
    });
  }

  ["start", "stop", "update", "check"].forEach(function (k) {
    if (wButtons[k]) wButtons[k].addEventListener("click", function () { runWatcherAction(k, wButtons[k]); });
  });

  // The bots the Config tab last listed: a "new bot" typed with one of their ids opens on that bot's connector.
  var listedBots = [];

  function renderBots(bots) {
    listedBots = bots || [];
    if (!bots || !bots.length) {
      statusBots.innerHTML = '<p class="hint">No bots have a webhook yet. Add one below.</p>';
      return;
    }
    statusBots.innerHTML = bots.map(function (b) {
      var info = b.error
        ? '<div class="bot-row-error">' + esc(b.error) + "</div>"
        : '<div class="bot-row-info">' + esc(b.connector || "grokbot") + (b.urlHost ? " · " + esc(b.urlHost) : "") + (b.keySet ? " · key set" : "") + (b.secretSet ? " · signing secret set" : "") + "</div>";
      return '<div class="bot-row"><div class="bot-row-main"><div class="bot-row-name" title="' + esc(b.bot) + '">' + esc(b.name || b.bot) + "</div>" + info + "</div>" +
        '<button class="btn-secondary btn-small setup-btn" data-bot="' + esc(b.bot) + '" data-name="' + esc(b.name || "") + '" data-connector="' + esc(b.connector || "") + '" type="button" aria-label="Set up the webhook of ' + esc(b.name || b.bot) + '">Set up</button></div>';
    }).join("");
  }

  statusBots.addEventListener("click", function (e) {
    var btn = e.target.closest ? e.target.closest(".setup-btn") : null;
    if (btn) openSetup(btn.getAttribute("data-bot"), btn.getAttribute("data-name"), btn.getAttribute("data-connector"));
  });

  rcToggle.addEventListener("change", function () {
    var wanted = rcToggle.checked;
    rcBusy = true;
    rcToggle.disabled = true;
    rcNote.textContent = "Saving…";
    rcNote.className = "hint";
    postJson(env, "/api/remote-control", { on: wanted })
      .then(function (data) {
        rcBusy = false;
        rcToggle.disabled = false;
        if (!data || !data.ok) {
          rcToggle.checked = !wanted;
          rcNote.textContent = (data && data.error) || "Could not save";
          rcNote.className = "error";
          return;
        }
        rcToggle.checked = data.enabled;
        rcNote.textContent = rcDefaultNote;
        rcNote.className = "hint";
      })
      .catch(function () {
        rcBusy = false;
        rcToggle.disabled = false;
        rcToggle.checked = !wanted;
        rcNote.textContent = "The setup page has closed. Ask your bot for a new link.";
        rcNote.className = "error";
      });
  });

  var mergeSelect = byId("merge-method");
  var mergeBusy = false;
  mergeSelect.addEventListener("change", function () {
    var wanted = mergeSelect.value;
    mergeBusy = true;
    mergeSelect.disabled = true;
    postJson(env, "/api/merge-method", { method: wanted })
      .then(function (data) {
        mergeBusy = false;
        mergeSelect.disabled = false;
        if (!data || !data.ok) {
          toast((data && data.error) || "Could not save the merge method", "error");
          return pollStatus();
        }
        mergeSelect.value = data.method;
        toast("Merge method saved: " + ({ merge: "merge commit", squash: "squash and merge", rebase: "rebase and merge" }[data.method] || data.method) + ".", "ok");
      })
      .catch(function () {
        mergeBusy = false;
        mergeSelect.disabled = false;
        toast("Could not save the merge method: the page has closed.", "error");
      });
  });

  function pollStatus() {
    env.fetch("/api/status", { credentials: "same-origin", headers: { Accept: "application/json" } })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        requestAnswered();
        if (!data || !data.ok) return;
        renderStatus(data.status);
        renderBots(data.status.bots);
        if (!rcBusy) rcToggle.checked = Boolean(data.status.claudeRemoteControl);
        if (!mergeBusy && data.status.mergeMethod) mergeSelect.value = data.status.mergeMethod.method;
      })
      .catch(requestFailed);
  }

  function openSetup(botId, botName, connector) {
    setupForm.open(botId, botName, connector);
    statusView.hidden = true;
    setupView.hidden = false;
    byId("name").focus();
  }

  byId("back-btn").addEventListener("click", function () {
    setupView.hidden = true;
    statusView.hidden = false;
    pollStatus();
  });

  // A Grok Bot agent ID: a UUID (the server checks it again on save).
  var BOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var newBotId = byId("new-bot-id");
  var newBotName = byId("new-bot-name");
  var newBotError = byId("new-bot-error");
  var newBotSetup = byId("new-bot-setup");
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
    if (!name) {
      newBotName.focus();
      return;
    }
    var listed = null;
    for (var i = 0; i < listedBots.length; i++) {
      if (String(listedBots[i].bot).toLowerCase() === id.toLowerCase()) listed = listedBots[i];
    }
    openSetup(id.toLowerCase(), name, listed && !listed.error ? listed.connector : undefined);
  });
  [newBotId, newBotName].forEach(function (input) {
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") newBotSetup.click();
    });
  });

  selectTab(win.location.hash.slice(1) || "active", false);
  pollStatus();
  env.setInterval(function () {
    pollStatus();
    if (!doc.hidden) refreshThreads(true);
  }, POLL_MS);
}

/** Start the page: the webhook form always (a bot's page is only that), the tabs on the status page. */
export function boot(env) {
  var mode = env.document.documentElement.getAttribute("data-mode") || "setup";
  var setupForm = initSetupMode(env);
  if (mode === "status") initStatusMode(env, setupForm);
}

/** Every function the page's script holds, in order (each may call the others). */
export const CLIENT_FUNCTIONS = [esc, codeText, icon, shortId, relativeTime, statusInfo, prLinks, threadsUrl, copyButtonHtml, actionInfo, actionButtonHtml, rowActionsHtml, selectable, remoteControlSub, rowHtml, announce, copyText, copyFromButton, debounce, csrfToken, postJson, connectorTexts, initSetupMode, actionOutcome, installRowsHtml, watcherButtons, watcherActionInfo, watcherOutcome, initStatusMode, boot];

export const PAGE_JS = `"use strict";
(function () {
${CLIENT_FUNCTIONS.map(String).join("\n\n")}

boot({
  window: window,
  document: document,
  navigator: navigator,
  fetch: window.fetch.bind(window),
  setTimeout: window.setTimeout.bind(window),
  clearTimeout: window.clearTimeout.bind(window),
  setInterval: window.setInterval.bind(window),
  now: Date.now,
});
})();
`;
