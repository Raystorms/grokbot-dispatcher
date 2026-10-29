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

/** An inline SVG icon (decorative: the control carrying it has its own label). */
export function icon(name, cls) {
  var paths = {
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"></rect><path d="M5 15V6a2 2 0 0 1 2-2h9"></path>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"></path>',
    terminal: '<path d="M5 7l5 5-5 5"></path><path d="M12 17h7"></path>',
    external: '<path d="M14 5h5v5"></path><path d="M19 5l-8 8"></path><path d="M18 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4"></path>',
    search: '<circle cx="11" cy="11" r="6.5"></circle><path d="M16 16l4 4"></path>',
    bolt: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6L13 3z"></path>',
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
 * The badge a thread's row shows: `{ label, tone }`. The user holding it, a run going and a pending question or
 * approval come first; then a Settled thread is "settled"; then an idle thread shows how its last run ended.
 */
export function statusInfo(row) {
  var status = row && row.status;
  if (status === "taken-over") return { label: "taken over", tone: "held" };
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

/** One thread's table row (a card on a narrow window). Every value is escaped; links are https or an app's own. */
export function rowHtml(row, nowMs) {
  var s = statusInfo(row);
  var title = row.title || row.threadId;
  var bot = row.botName || row.bot;
  var prs = prLinks(row.prUrls);
  var when = relativeTime(row.lastActivityAt, nowMs);
  var path = row.worktreePath;
  var sub = row.state === "settled" && row.runStatus ? '<span class="sub">last run ' + esc(statusInfo({ status: "idle", runStatus: row.runStatus }).label) + "</span>" : "";
  var branch =
    (row.branch ? '<code class="mono-cell" title="' + esc(row.branch) + '">' + esc(row.branch) + "</code>" : "") +
    (prs.length ? '<div class="prs">' + prs.map(function (p) { return '<a class="pr" href="' + esc(p.href) + '" target="_blank" rel="noopener noreferrer" title="' + esc(p.href) + '">' + esc(p.label) + "</a>"; }).join("") + "</div>" : "");
  var actions =
    copyButtonHtml(row.threadId, "Copy thread ID of " + title, "Copy thread ID", "copy") +
    (row.open ? copyButtonHtml(row.open, "Copy the command that opens " + title + " live", "Copy open command", "terminal") : "") +
    (row.appLink ? '<a class="app-link" href="' + esc(row.appLink) + '" aria-label="Open ' + esc(title) + ' in app">' + icon("external") + "Open in app</a>" : "");
  return '<tr data-thread="' + esc(row.threadId) + '">' +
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

  function formBody() {
    var botInput = doc.getElementById("bot");
    var botHidden = doc.getElementById("bot-hidden");
    var nameField = doc.getElementById("name");
    var body = { url: doc.getElementById("url").value, key: keyInput.value };
    if (nameField) body.name = nameField.value;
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
    postJson(env, "/api/save", formBody())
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
        doc.getElementById("done").hidden = false;
      })
      .catch(function () {
        if (epoch.bot !== mine) return;
        saveBtn.disabled = false;
        showError(closedText);
      });
  });

  return {
    open: function (botId, botName) {
      epoch.bot++;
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

  /** Show a threads answer; `countsOnly` keeps the rows as they are (a poll that found them in use). */
  function renderThreads(data, tab, countsOnly) {
    byId("count-active").textContent = String(data.counts.active);
    byId("count-settled").textContent = String(data.counts.settled);
    renderFacets(data.facets);
    if (countsOnly) return;
    var noun = tab === "active" ? "active" : "settled";
    var rows = data.threads || [];
    var nowMs = env.now();
    tbody.innerHTML = rows.map(function (r) { return rowHtml(r, nowMs); }).join("");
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
  botSelect.addEventListener("change", function () { view.bot = botSelect.value; refreshThreads(); });
  backendSelect.addEventListener("change", function () { view.backend = backendSelect.value; refreshThreads(); });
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
    if (btn) copyFromButton(btn, env);
  });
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

  function renderStatus(s) {
    var w = s.watcher || {};
    var b = s.backend || {};
    var wDot = w.running ? "dot-ok" : "dot-off";
    var bDot = b.reachable ? "dot-ok" : "dot-warn";
    var wText = w.running ? "running" + (w.trackedThreads != null ? " · " + w.trackedThreads + " thread" + (w.trackedThreads === 1 ? "" : "s") : "") : (w.reason || "stopped");
    var bName = b.label || b.name || "Backend";
    var bText = b.reachable ? "reachable" : (b.error || "unreachable");
    pills.innerHTML =
      '<span class="pill"><span class="dot ' + wDot + '"></span>Watcher ' + esc(w.running ? "running" : "stopped") + "</span>" +
      '<span class="pill"><span class="dot ' + bDot + '"></span>' + esc(bName) + " " + esc(b.reachable ? "reachable" : "unreachable") + "</span>";
    statusPanel.innerHTML =
      '<dl class="kv"><dt>Watcher</dt><dd><span class="dot ' + wDot + '"></span>' + esc(wText) + "</dd>" +
      (w.pid ? "<dt>Watcher pid</dt><dd>" + esc(w.pid) + "</dd>" : "") +
      "<dt>" + esc(bName) + "</dt><dd><span class=\"dot " + bDot + '"></span>' + esc(bText) + "</dd>" +
      (w.lastError ? '<dt>Last error</dt><dd class="bot-row-error">' + esc(w.lastError) + "</dd>" : "") + "</dl>";
  }

  function renderBots(bots) {
    if (!bots || !bots.length) {
      statusBots.innerHTML = '<p class="hint">No bots have a webhook yet. Add one below.</p>';
      return;
    }
    statusBots.innerHTML = bots.map(function (b) {
      var info = b.error
        ? '<div class="bot-row-error">' + esc(b.error) + "</div>"
        : '<div class="bot-row-info">' + esc(b.connector || "grokbot") + (b.urlHost ? " · " + esc(b.urlHost) : "") + (b.keySet ? " · key set" : "") + "</div>";
      return '<div class="bot-row"><div class="bot-row-main"><div class="bot-row-name" title="' + esc(b.bot) + '">' + esc(b.name || b.bot) + "</div>" + info + "</div>" +
        '<button class="btn-secondary btn-small setup-btn" data-bot="' + esc(b.bot) + '" data-name="' + esc(b.name || "") + '" type="button" aria-label="Set up the webhook of ' + esc(b.name || b.bot) + '">Set up</button></div>';
    }).join("");
  }

  statusBots.addEventListener("click", function (e) {
    var btn = e.target.closest ? e.target.closest(".setup-btn") : null;
    if (btn) openSetup(btn.getAttribute("data-bot"), btn.getAttribute("data-name"));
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

  function pollStatus() {
    env.fetch("/api/status", { credentials: "same-origin", headers: { Accept: "application/json" } })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        requestAnswered();
        if (!data || !data.ok) return;
        renderStatus(data.status);
        renderBots(data.status.bots);
        if (!rcBusy) rcToggle.checked = Boolean(data.status.claudeRemoteControl);
      })
      .catch(requestFailed);
  }

  function openSetup(botId, botName) {
    setupForm.open(botId, botName);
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
    openSetup(id.toLowerCase(), name);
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
export const CLIENT_FUNCTIONS = [esc, icon, shortId, relativeTime, statusInfo, prLinks, threadsUrl, copyButtonHtml, rowHtml, announce, copyText, copyFromButton, debounce, csrfToken, postJson, initSetupMode, initStatusMode, boot];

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
