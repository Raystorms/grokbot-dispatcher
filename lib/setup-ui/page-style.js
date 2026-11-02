/**
 * The setup page's stylesheet, served at `/app.css` (lib/setup-ui/server.js): light and dark from the system's
 * colour scheme, the tabs, the thread table (cards on a narrow window) and the Config tab's cards. Plain CSS, no
 * external assets; the CSP allows no inline style, so every look the client script needs is a class here.
 */
export const PAGE_CSS = `:root {
  color-scheme: light dark;
  --bg: #f4f5f8; --surface: #ffffff; --surface-2: #f7f8fa; --border: #e2e5eb; --border-strong: #cbd1da;
  --text: #1b2130; --muted: #5d6677; --faint: #8a93a3;
  --accent: #2563eb; --accent-hover: #1d4ed8; --accent-soft: #e8efff; --accent-text: #ffffff; --focus: #3b82f6;
  --ok: #15803d; --ok-soft: #e7f6ec; --warn: #b45309; --warn-soft: #fdf3e2; --bad: #b91c1c; --bad-soft: #fdecec;
  --info: #1d4ed8; --info-soft: #e8efff; --held: #7c3aed; --held-soft: #f1eaff; --idle: #64748b; --idle-soft: #eef1f5;
  --shadow: 0 1px 2px rgba(16, 24, 40, .05), 0 1px 3px rgba(16, 24, 40, .06);
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  --radius: 10px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f1218; --surface: #171b23; --surface-2: #1d222c; --border: #2a303c; --border-strong: #3a4250;
    --text: #e6e9ef; --muted: #a2abba; --faint: #7a8496;
    --accent: #5b8cff; --accent-hover: #7aa2ff; --accent-soft: #1d2a4a; --accent-text: #0b1020; --focus: #7aa2ff;
    --ok: #4ade80; --ok-soft: #13301f; --warn: #fbbf24; --warn-soft: #33270f; --bad: #f87171; --bad-soft: #3a1717;
    --info: #93b4ff; --info-soft: #1d2a4a; --held: #c4a5ff; --held-soft: #2a1f45; --idle: #a2abba; --idle-soft: #232936;
    --shadow: 0 1px 2px rgba(0, 0, 0, .4);
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
a { color: var(--accent); }
a:hover { color: var(--accent-hover); }
code { font-family: var(--mono); font-size: .82em; }
[hidden] { display: none !important; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.copy-buffer { position: fixed; top: 0; left: -9999px; width: 1px; height: 1px; opacity: 0; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.skip-link { position: absolute; left: .75rem; top: -3rem; z-index: 10; padding: .5rem .8rem; border-radius: 8px; background: var(--accent); color: var(--accent-text); text-decoration: none; font-weight: 600; }
.skip-link:focus { top: .75rem; color: var(--accent-text); }

/* Top bar and tabs */
.topbar { position: sticky; top: 0; z-index: 5; background: var(--surface); border-bottom: 1px solid var(--border); }
.topbar-inner { max-width: 82rem; margin: 0 auto; padding: .7rem 1.25rem 0; }
.topbar-row { display: flex; align-items: center; justify-content: space-between; gap: .75rem 1.25rem; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: .55rem; margin: 0; font-size: 1.05rem; font-weight: 700; letter-spacing: -.01em; }
.brand-mark { display: inline-grid; place-items: center; width: 1.7rem; height: 1.7rem; border-radius: 8px; background: var(--accent); color: var(--accent-text); }
.pills { display: flex; gap: .5rem; flex-wrap: wrap; font-size: .82rem; }
.pill { display: inline-flex; align-items: center; gap: .4rem; padding: .2rem .65rem; border: 1px solid var(--border); border-radius: 999px; background: var(--surface-2); color: var(--muted); white-space: nowrap; }
.tabs { display: flex; gap: .25rem; margin-top: .55rem; overflow-x: auto; scrollbar-width: none; }
.tab { position: relative; display: inline-flex; align-items: center; gap: .5rem; margin: 0; padding: .6rem .85rem .7rem; border: 0; border-radius: 8px 8px 0 0; background: none; color: var(--muted); font: inherit; font-weight: 600; white-space: nowrap; cursor: pointer; }
.tab:hover { color: var(--text); background: var(--surface-2); }
.tab[aria-selected="true"] { color: var(--accent); }
.tab[aria-selected="true"]::after { content: ""; position: absolute; left: .5rem; right: .5rem; bottom: 0; height: 3px; border-radius: 3px 3px 0 0; background: var(--accent); }
.tab:focus-visible { outline-offset: -2px; }
.count { min-width: 1.6rem; padding: 0 .45rem; border-radius: 999px; background: var(--idle-soft); color: var(--muted); font-size: .76rem; line-height: 1.35rem; text-align: center; font-variant-numeric: tabular-nums; }
.tab[aria-selected="true"] .count { background: var(--accent-soft); color: var(--accent); }

main { max-width: 82rem; margin: 0 auto; padding: 1.25rem; }
.panel:focus-visible { outline: none; }
h1 { margin: 0 0 .4rem; font-size: 1.3rem; }
h2 { margin: 0 0 .75rem; font-size: 1rem; }
.hint { color: var(--muted); font-size: .9rem; margin: 0 0 1rem; }

/* Buttons and inputs */
label { display: block; margin: 1rem 0 .3rem; font-weight: 600; font-size: .9rem; }
input, select { width: 100%; padding: .55rem .7rem; border: 1px solid var(--border-strong); border-radius: 8px; font: inherit; background: var(--surface); color: inherit; }
input:focus, select:focus { outline: 2px solid var(--focus); outline-offset: 1px; border-color: var(--focus); }
.btn, button { display: inline-flex; align-items: center; justify-content: center; gap: .4rem; margin: 0; padding: .55rem 1rem; border: 1px solid transparent; border-radius: 8px; background: var(--accent); color: var(--accent-text); font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; }
.btn:hover, button:hover { background: var(--accent-hover); color: var(--accent-text); }
button:disabled { opacity: .55; cursor: default; }
.btn-secondary { background: var(--surface); color: var(--text); border-color: var(--border-strong); }
.btn-secondary:hover { background: var(--surface-2); color: var(--text); }
.btn-small { padding: .35rem .8rem; font-size: .85rem; }
.btn-block { width: 100%; margin-top: 1.25rem; }
.error { margin: 1rem 0 0; padding: .6rem .8rem; border-radius: 8px; background: var(--bad-soft); color: var(--bad); font-size: .9rem; }
.notice { margin: 0 0 1rem; padding: .6rem .8rem; border-radius: 8px; background: var(--warn-soft); color: var(--warn); font-size: .88rem; }
.test-result { margin: .75rem 0 0; padding: .6rem .8rem; border-radius: 8px; font-size: .9rem; }
.test-result.ok { background: var(--ok-soft); color: var(--ok); }
.test-result.fail { background: var(--bad-soft); color: var(--bad); }
.test-result.pending { background: var(--surface-2); color: var(--muted); }
.watcher-controls .form-actions { margin-top: 1rem; }
.watcher-controls .form-actions button { flex: 0 1 auto; }
.hint-inline { color: var(--muted); font-size: .85rem; }

/* Cards */
.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); padding: 1.25rem; }
.card + .card { margin-top: 1rem; }
.card-narrow { max-width: 34rem; margin: 2rem auto; }
.config-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 28rem), 1fr)); gap: 1rem; align-items: start; }
.config-grid .card + .card { margin-top: 0; }
.card-wide { grid-column: 1 / -1; }
.kv { display: grid; grid-template-columns: auto 1fr; gap: .45rem 1rem; margin: 0; font-size: .9rem; }
.kv dt { color: var(--muted); }
.kv dd { margin: 0; display: flex; align-items: center; gap: .45rem; min-width: 0; overflow-wrap: anywhere; }
.done dl { display: grid; grid-template-columns: auto 1fr; gap: .35rem 1rem; margin: 0 0 1rem; }
.done dt { color: var(--muted); }
.done dd { margin: 0; font-weight: 600; }
.bot { margin: 0 0 .5rem; }
.bot-id { color: var(--muted); font: .8rem var(--mono); }
.form-actions { display: flex; gap: .6rem; flex-wrap: wrap; margin-top: 1.25rem; }
.form-actions button { flex: 1 1 8rem; }

/* Dots and status badges */
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: currentColor; }
.dot-ok { color: var(--ok); }
.dot-warn { color: var(--warn); }
.dot-off { color: var(--faint); }
.dot-bad { color: var(--bad); }
.badge { display: inline-flex; align-items: center; gap: .4rem; padding: .15rem .6rem; border-radius: 999px; font-size: .8rem; font-weight: 600; white-space: nowrap; }
.tone-run { background: var(--info-soft); color: var(--info); }
.tone-run .dot { animation: pulse 1.6s ease-in-out infinite; }
.tone-wait { background: var(--warn-soft); color: var(--warn); }
.tone-done { background: var(--ok-soft); color: var(--ok); }
.tone-fail { background: var(--bad-soft); color: var(--bad); }
.tone-limit { background: var(--warn-soft); color: var(--warn); }
.tone-held { background: var(--held-soft); color: var(--held); }
.tone-idle, .tone-settled, .tone-unknown { background: var(--idle-soft); color: var(--idle); }
.tone-pending { background: var(--accent-soft); color: var(--accent); }
.tone-pending .dot { animation: pulse 1s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .tone-run .dot, .tone-pending .dot { animation: none; } }

/* Bots (Config) */
.bot-row { display: flex; align-items: center; gap: .75rem; padding: .6rem 0; border-bottom: 1px solid var(--border); }
.bot-row:last-child { border-bottom: 0; }
.bot-row-main { flex: 1; min-width: 0; }
.bot-row-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bot-row-info { color: var(--muted); font-size: .85rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bot-row-error { color: var(--bad); font-size: .85rem; }
.new-bot-row { display: flex; gap: .5rem; align-items: center; margin-top: 1rem; flex-wrap: wrap; }
.new-bot-row input { flex: 2 1 14rem; width: auto; }
.new-bot-row input + input { flex: 1 1 8rem; }
.backend-list { list-style: none; margin: .9rem 0 0; padding: .75rem 0 0; border-top: 1px solid var(--border); }
.backend-row { display: flex; align-items: flex-start; gap: .6rem; padding: .35rem 0; font-size: .9rem; }
.backend-row .dot { margin-top: .45rem; }
.backend-main { min-width: 0; }
.backend-name { font-weight: 600; }
.backend-state { font-weight: 500; color: var(--muted); }
.backend-state.state-ready { color: var(--ok); }
.backend-state.state-needs-login { color: var(--warn); }
.backend-state.state-unreachable { color: var(--bad); }
.backend-detail { color: var(--faint); font-weight: 400; }
.backend-hint { color: var(--muted); font-size: .85rem; }
.backend-hint code, .backend-detail code { padding: 0 .25rem; border-radius: 4px; background: var(--surface-2); color: var(--text); }
.pill-state { color: var(--text); font-weight: 600; }
.toggle-row { display: flex; align-items: flex-start; gap: .65rem; margin: 0; font-weight: 500; cursor: pointer; }
.toggle-row input { flex-shrink: 0; width: 2.4rem; height: 1.35rem; margin: .1rem 0 0; padding: 0; border-radius: 999px; appearance: none; -webkit-appearance: none; background: var(--border-strong); position: relative; cursor: pointer; transition: background .15s; }
.toggle-row input::before { content: ""; position: absolute; top: .15rem; left: .15rem; width: 1.05rem; height: 1.05rem; border-radius: 50%; background: #fff; transition: transform .15s; }
.toggle-row input:checked { background: var(--accent); }
.toggle-row input:checked::before { transform: translateX(1.05rem); }
.back-btn { margin-bottom: 1rem; }

/* Sessions: toolbar */
.toolbar { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; margin-bottom: .9rem; }
.search { position: relative; flex: 1 1 18rem; }
.search svg { position: absolute; left: .7rem; top: 50%; transform: translateY(-50%); color: var(--faint); pointer-events: none; }
.search input { padding-left: 2.2rem; padding-right: 2.2rem; }
.search kbd { position: absolute; right: .6rem; top: 50%; transform: translateY(-50%); padding: 0 .4rem; border: 1px solid var(--border-strong); border-radius: 5px; color: var(--faint); font: .75rem var(--mono); }
.search input:focus + kbd, .search input:not(:placeholder-shown) + kbd { display: none; }
.toolbar select { flex: 0 1 11rem; width: auto; }
.summary { margin: 0; color: var(--muted); font-size: .85rem; }
.list-head { display: flex; align-items: center; justify-content: space-between; gap: .5rem 1rem; flex-wrap: wrap; min-height: 2.2rem; margin: 0 0 .6rem; }
.bulk-bar { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; padding: .25rem .35rem .25rem .8rem; border: 1px solid var(--accent); border-radius: 999px; background: var(--accent-soft); }
.bulk-count { color: var(--accent); font-size: .85rem; font-weight: 600; font-variant-numeric: tabular-nums; }
.bulk-bar .btn-small { border-radius: 999px; }
.bulk-bar .linkish { font-size: .85rem; padding-right: .5rem; }
.linkish { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; font-weight: 600; text-decoration: underline; cursor: pointer; }
.linkish:hover { background: none; color: var(--accent-hover); }

/* Sessions: table */
.table-wrap { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
table.threads { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: .9rem; }
.threads th { padding: .6rem .8rem; background: var(--surface-2); border-bottom: 1px solid var(--border); color: var(--muted); font-size: .75rem; font-weight: 600; text-align: left; text-transform: uppercase; letter-spacing: .04em; white-space: nowrap; }
.threads td { padding: .7rem .8rem; border-bottom: 1px solid var(--border); vertical-align: top; min-width: 0; }
.threads tbody tr:last-child td { border-bottom: 0; }
.threads tbody tr:hover td { background: var(--surface-2); }
.col-select { width: 2.6rem; }
.threads th.col-select, .threads td.c-select { padding-right: 0; }
.threads input[type="checkbox"] { width: 1.05rem; height: 1.05rem; margin: .15rem 0 0; padding: 0; accent-color: var(--accent); cursor: pointer; }
.threads input[type="checkbox"]:disabled { cursor: default; opacity: .4; }
.threads tbody tr.is-selected td { background: var(--accent-soft); }
.threads tbody tr.is-pending td { opacity: .7; }
.threads tbody tr.is-pending td.c-status { opacity: 1; }
.col-status { width: 9.5rem; }
.col-branch { width: 15%; }
.col-path { width: 17%; }
.col-when { width: 8.5rem; }
.col-actions { width: 14.5rem; }
.t-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.t-meta { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem .45rem; margin-top: .3rem; color: var(--muted); font-size: .8rem; min-width: 0; }
.chip { display: inline-flex; align-items: center; padding: 0 .45rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface-2); color: var(--muted); font-size: .75rem; line-height: 1.3rem; white-space: nowrap; }
.chip-bot { color: var(--text); font-weight: 600; }
.tid { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--faint); }
.mono-cell { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.prs { display: flex; flex-wrap: wrap; gap: .3rem; margin-top: .3rem; }
.pr { font-weight: 600; font-size: .82rem; text-decoration: none; }
.pr:hover { text-decoration: underline; }
.none { color: var(--faint); }
.sub { display: block; color: var(--faint); font-size: .78rem; margin-top: .2rem; }
time { white-space: nowrap; }
.actions { display: flex; gap: .3rem; align-items: center; justify-content: flex-end; flex-wrap: nowrap; }
.icon-btn { position: relative; width: 2rem; height: 2rem; padding: 0; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--muted); }
.icon-btn:hover { background: var(--surface-2); color: var(--text); border-color: var(--border-strong); }
.icon-btn .i-done { display: none; }
.icon-btn.is-copied { color: var(--ok); border-color: var(--ok); }
.icon-btn.is-copied .i-copy { display: none; }
.icon-btn.is-copied .i-done { display: inline; }
.icon-btn.is-failed { color: var(--bad); border-color: var(--bad); }
[data-tip]::after { content: attr(data-tip); position: absolute; bottom: calc(100% + 6px); right: 0; z-index: 4; padding: .25rem .5rem; border-radius: 6px; background: var(--text); color: var(--bg); font-size: .75rem; font-weight: 600; white-space: nowrap; pointer-events: none; opacity: 0; transform: translateY(2px); transition: opacity .12s, transform .12s; }
[data-tip]:hover::after, [data-tip]:focus-visible::after, .is-copied[data-tip]::after, .is-failed[data-tip]::after { opacity: 1; transform: none; }
.icon-btn:disabled:hover { background: var(--surface); color: var(--muted); border-color: var(--border); }
.icon-act.act-settle:hover:not(:disabled), .icon-act.act-unsettle:hover:not(:disabled) { color: var(--accent); border-color: var(--accent); }
.icon-act.act-takeover:hover:not(:disabled), .icon-act.act-handback:hover:not(:disabled) { color: var(--held); border-color: var(--held); }
.icon-act.act-handback { color: var(--held); border-color: var(--held-soft); background: var(--held-soft); }

/* Toasts and the confirm dialog */
.toasts { position: fixed; right: 1rem; bottom: 1rem; z-index: 20; display: flex; flex-direction: column; gap: .5rem; width: min(26rem, calc(100vw - 2rem)); pointer-events: none; }
.toast { display: flex; align-items: flex-start; gap: .6rem; padding: .7rem .6rem .7rem .9rem; border: 1px solid var(--border); border-left-width: 4px; border-radius: 8px; background: var(--surface); color: var(--text); box-shadow: 0 8px 24px rgba(16, 24, 40, .16); font-size: .9rem; pointer-events: auto; }
.toast span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.toast-ok { border-left-color: var(--ok); }
.toast-error { border-left-color: var(--bad); background: var(--bad-soft); }
.toast .icon-btn { width: 1.6rem; height: 1.6rem; flex-shrink: 0; border: 0; background: none; }
dialog.confirm { max-width: 28rem; width: calc(100vw - 2rem); padding: 1.25rem; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text); box-shadow: 0 16px 48px rgba(16, 24, 40, .28); }
dialog.confirm::backdrop { background: rgba(10, 14, 22, .45); }
dialog.confirm .hint { margin-bottom: 0; }
.app-link { display: inline-flex; align-items: center; gap: .3rem; height: 2rem; padding: 0 .6rem; border: 1px solid var(--border); border-radius: 8px; font-size: .8rem; font-weight: 600; text-decoration: none; white-space: nowrap; }
.app-link:hover { background: var(--surface-2); }
.empty { padding: 2.5rem 1rem; text-align: center; color: var(--muted); }
.empty strong { display: block; margin-bottom: .25rem; color: var(--text); font-size: 1rem; }

.t-meta .t-path { display: none; }
@media (max-width: 1100px) {
  .col-path, .threads td.c-path { display: none; }
  .t-meta .t-path { display: inline; }
}
@media (max-width: 760px) {
  .topbar-inner { padding: .6rem .8rem 0; }
  main { padding: .9rem .8rem; }
  .tab { padding: .55rem .6rem .65rem; }
  .toolbar select { flex: 1 1 8rem; }
  table.threads, .threads tbody, .threads tr, .threads td { display: block; width: 100%; }
  .threads thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }
  .threads tr { position: relative; padding: .8rem .9rem; border-bottom: 1px solid var(--border); }
  .threads tbody tr:last-child { border-bottom: 0; }
  .threads tbody tr:hover td { background: none; }
  .threads td { padding: .15rem 0; border: 0; }
  .threads td.c-path { display: none; }
  .threads td.c-status { margin-bottom: .25rem; }
  .threads td.c-branch:empty, .threads td.c-branch .none { display: none; }
  .threads td.c-when { color: var(--muted); font-size: .8rem; }
  .threads td.c-actions { position: static; width: auto; padding: .4rem 0 0; }
  .threads td.c-select { position: absolute; top: .85rem; left: .9rem; width: auto; padding: 0; }
  .threads tr { padding-left: 2.6rem; }
  .actions { margin-top: 0; justify-content: flex-start; flex-wrap: wrap; }
}
@media (max-width: 520px) {
  .tab-long { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
}
`;
