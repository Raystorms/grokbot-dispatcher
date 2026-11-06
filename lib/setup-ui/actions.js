import path from "node:path";
import { DEFAULT_KEY_HEADER, findBotConfig, readNotifyConfig, setBotNotifyConfig, setupConnector } from "../state/notify-config.js";
import { connectorType, DEFAULT_CONNECTOR, getNotifier, setupConnectors, unknownConnectorError } from "../notifiers/index.js";
import { redactSecrets } from "../redact.js";
import { liveFields, readLiveThreads } from "../sessions/overview.js";
import { claudeRemoteControlEnabled, configuredMergeMethod, DEFAULT_MERGE_METHOD, MERGE_METHODS, readSettings, setClaudeRemoteControl, setMergeMethod } from "../state/settings.js";
import { toWake } from "../wake/format.js";
import { ensureWatcherRunning, watcherStatus as defaultWatcherStatus } from "../watcher/supervisor.js";
import { findBackend, selectBackend } from "../backend/index.js";
import { backendStatuses } from "../backend/status.js";
import { ORGANIZE_ACTIONS, organizeThread, takeoverThread } from "../sessions/thread-actions.js";
import { botDisplayName, parseBotId, readBots, setBotName, validateBotName } from "../state/bots.js";
import { getThread, listThreads as storeListThreads, storeSummary } from "../state/thread-store.js";
import { readTakeovers } from "../state/takeover-store.js";
import { createWatcherControl } from "./watcher-control.js";

/** The bot a save or test is for: --bot (already an ID), else the agent ID typed on the page. */
export function pageBotId(bot, typedBot) {
  if (bot) return bot;
  try {
    return parseBotId(typedBot);
  } catch {
    throw new Error("Bot ID must be the bot's Grok Bot agent ID: a UUID (8-4-4-4-12 hex digits)");
  }
}

/** The display name a save keeps: the one typed, else the one kept; a bot with neither needs one typed. */
export function pageBotName(id, typedName, deps = {}) {
  if (typeof typedName === "string" && typedName.trim()) return validateBotName(typedName);
  const kept = botDisplayName(id, deps);
  if (!kept) throw new Error("Bot name is needed: the name shown in thread titles and on this page");
  return kept;
}

/** How long sendTest waits for the webhook to answer. */
export const SEND_TEST_TIMEOUT_MS = 10_000;

/**
 * How long one backend's live read (lib/sessions/overview.js readLiveThreads) serves the page's thread lists: a
 * search typed on the page asks again on every pause, and none of those should reach a backend each time.
 */
export const LIVE_TTL_MS = 5_000;

/** How long one `GET /api/threads` waits for a backend's live read before it answers without it. */
export const LIVE_READ_WAIT_MS = 8_000;

/** The most threads one `GET /api/threads` returns (the page asks for fewer; the counts are always whole). */
export const MAX_THREADS = 500;

/** The actions a thread's row offers (`POST /api/thread-action`), each run as its CLI command runs it. */
export const THREAD_ACTIONS = Object.freeze(["settle", "unsettle", "takeover", "handback"]);

/** The most threads one bulk action takes (the page selects at most the rows it shows, 200). */
export const MAX_ACTION_THREADS = 200;

/** How many threads of one bulk action are worked on at a time. */
const ACTION_CONCURRENCY = 4;

/** `items.map(fn)` with at most `limit` calls of `fn` under way at once, in order. */
async function mapLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Whether a row's move is under way: the page's Settle or Reactivate reached the backend (its live state says
 * settled, or not), and the watcher hasn't moved the thread in the store yet (it does on its next look).
 */
function pendingMove(state, liveSettled) {
  if (state === "active" && liveSettled === true) return "settling";
  if (state === "settled" && liveSettled === false) return "reactivating";
  return null;
}

/**
 * Gather current status: watcher state, every backend's status (lib/backend/status.js: ready, not installed, needs
 * login or unreachable, with a hint; each kept STATUS_TTL_MS, so the page's poll starts no process each time) and
 * the one a launch uses (`selected`), each configured bot's connector info, the claude backend's Remote Control
 * opt-in and the merge method (the page's header and Config tab; its thread lists are listThreads'), and, with
 * `control` (lib/setup-ui/watcher-control.js), `watcherControl`: this install's checkout and the watcher buttons'
 * state. All I/O goes through deps (watcherStatus, backends, configFile, settingsFile). Never includes the webhook
 * key in its output.
 */
async function gatherStatusImpl(deps, control) {
  const getWatcher = deps.watcherStatus ?? defaultWatcherStatus;
  // Watcher state.
  const watcher = getWatcher(deps);
  const backends = await backendStatuses({ ...(deps.backendTimeoutMs ? { timeoutMs: deps.backendTimeoutMs } : {}) }, deps);
  let selected;
  try {
    selected = selectBackend({ env: deps.env }).name;
  } catch {
    selected = null;
  }

  // Configured bots (by ID) with their display names and connectors; the key is never included.
  const config = readNotifyConfig(deps);
  const names = readBots(deps);
  const bots = Object.entries(config.bots ?? {}).map(([id, entry]) => {
    const name = names[id.toLowerCase()]?.name ?? null;
    const type = connectorType(entry);
    const notifier = getNotifier(type);
    if (!notifier) {
      return { bot: id, name, connector: type, error: entry.error ?? unknownConnectorError(entry) };
    }
    return { bot: id, name, connector: type, ...notifier.describe(entry) };
  });

  const settings = (deps.readSettings ?? readSettings)(deps.settingsFile);
  const claudeRemoteControl = claudeRemoteControlEnabled(settings);
  const configured = configuredMergeMethod(settings);

  return {
    watcher,
    backends,
    selected,
    bots,
    claudeRemoteControl,
    mergeMethod: { method: configured ?? DEFAULT_MERGE_METHOD, set: Boolean(configured), methods: MERGE_METHODS },
    ...(control ? { watcherControl: await control.status() } : {}),
  };
}

/** A PR link's number (`…/pull/17` -> "17"), or null. */
function prNumber(url) {
  const m = /\/pulls?\/(\d+)(?:[/?#].*)?$/i.exec(String(url));
  return m ? m[1] : null;
}

/**
 * The text a page search looks in, lower case: the thread id, title, bot (ID and display name), backend, branch,
 * project, worktree, model, CLI session id and each PR (its link and `#<number>`); the title, branch and worktree
 * both as stored and as the row shows them (its backend's live values, lib/sessions/overview.js liveFields).
 */
function searchText(rec, botName, live) {
  const prs = Array.isArray(rec.prUrls) ? rec.prUrls.filter((u) => typeof u === "string") : [];
  return [rec.threadId, rec.title, live?.title, rec.bot, botName, rec.backend, rec.branch, live?.branch, rec.projectTitle, rec.worktreePath, live?.worktreePath, rec.model, rec.sessionId, ...prs, ...prs.map((u) => prNumber(u)).filter(Boolean).map((n) => `#${n}`)]
    .filter((x) => typeof x === "string" && x)
    .join("\n")
    .toLowerCase();
}

/**
 * Whether a page search matches a thread: every word of `q` is found in its searchText (so `#17` finds PR 17, `fix
 * tests` a title with both, a thread id's first characters that thread).
 */
function matchesSearch(rec, botName, live, q) {
  const terms = String(q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const text = searchText(rec, botName, live);
  return terms.every((t) => text.includes(t));
}

/** When a thread last did something, for sorting and showing: its backend's latest activity, else its record's last change. */
function activityOf(row) {
  return row.lastActivityAt ?? row.settledAt ?? row.updatedAt ?? row.createdAt ?? "";
}

/**
 * What the setup page can do. Each action takes plain values and returns a safe result (never the key);
 * `deps` reaches setBotNotifyConfig and readNotifyConfig (configFile, secureSecretFile, ...).
 */
export function createSetupActions({ bot = null, header = null, connector = null } = {}, givenDeps = {}) {
  // bots.json sits next to notify.json in the data folder: a page given its own notify.json keeps names beside it.
  const deps = givenDeps.configFile && !givenDeps.botsFile ? { ...givenDeps, botsFile: path.join(path.dirname(givenDeps.configFile), "bots.json") } : givenDeps;
  const now = deps.now ?? Date.now;
  /** backend -> { at, read }: each backend's last finished live read, fresh for LIVE_TTL_MS from when it finished. */
  const liveCache = new Map();
  /** backend -> the live read on its way: one per backend at a time, shared by every request however long it takes. */
  const inflight = new Map();
  /** The status page's watcher buttons (a bot's own page has none). */
  const control = bot ? null : createWatcherControl(deps);

  /** One backend's live read: the one on its way, else a new one; liveCache gets its result when it finishes. */
  function readBackend(name) {
    let reading = inflight.get(name);
    if (!reading) {
      reading = Promise.resolve()
        .then(() => (deps.readLiveThreads ?? readLiveThreads)([name], {}, deps))
        .then(
          (m) => m.get(name) ?? { live: null, open: null, warnings: [] },
          (e) => ({ live: null, open: null, warnings: [redactSecrets(e?.message ?? String(e))] }),
        )
        .then((read) => {
          liveCache.set(name, { at: now(), read });
          return read;
        })
        .finally(() => inflight.delete(name));
      inflight.set(name, reading);
    }
    return reading;
  }

  /**
   * One backend's live read for a request, waiting at most LIVE_READ_WAIT_MS: a backend that doesn't answer by then
   * leaves this request its last read (or none) and a warning, and its read goes on for the next request.
   */
  async function liveRead(name) {
    const hit = liveCache.get(name);
    if (hit && now() - hit.at < LIVE_TTL_MS) return hit.read;
    const waitMs = deps.liveReadWaitMs ?? LIVE_READ_WAIT_MS;
    const late = {
      live: hit?.read.live ?? null,
      open: hit?.read.open ?? null,
      warnings: [`The "${name}" backend didn't answer within ${waitMs / 1000} s: ${hit ? "its threads show their last known state" : "its threads show as unknown"}`],
    };
    // Resolves to the fallback, not a rejection: the list goes out without this backend's newest state, and the
    // read itself carries on (inflight), so it isn't torn down here. The timer is cleared in finally.
    let timer;
    try {
      return await Promise.race([readBackend(name), new Promise((resolve) => (timer = setTimeout(() => resolve(late), waitMs)))]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The live read of each backend named, each read on its own (a slow backend never holds up another's). */
  async function liveReads(backendNames) {
    const reads = await Promise.all(backendNames.map((name) => liveRead(name)));
    return new Map(backendNames.map((name, i) => [name, reads[i]]));
  }

  /**
   * The bots and backends the store has, for the page's filters: one bot on a bot's own page, else every bot (never
   * narrowed by the bot filter itself, so picking a bot leaves every other choice in both dropdowns).
   */
  function facets(scopedBot, nameOf) {
    const summary = storeSummary(deps);
    const byBot = summary.byBot ?? {};
    const ids = Object.keys(byBot).filter((b) => !scopedBot || b.toLowerCase() === String(scopedBot).toLowerCase());
    const bots = ids.map((b) => ({ bot: b, botName: nameOf(b) })).sort((x, y) => String(x.botName ?? x.bot).localeCompare(String(y.botName ?? y.bot)));
    const backends = scopedBot ? [...new Set(ids.flatMap((b) => Object.keys(byBot[b].byBackend ?? {})))] : Object.keys(summary.byBackend ?? {});
    return { bots, backends: backends.sort() };
  }

  /** The connector --connector fixed for this page; a `--header` (Grok Bot's) fixes grokbot. null: the page offers the choice. */
  const fixed = connector || (header ? DEFAULT_CONNECTOR : null);

  /**
   * The connector and header a save or test uses. Connector: the fixed one, else the page's choice, else the one the
   * bot already has (when it can be set up here), else grokbot. Header (grokbot only): --header, else the one the bot
   * already uses, else the default, so a save from the page doesn't reset a header set with `notify set --header`.
   */
  function chooseConnector(typedConnector, existing) {
    const current = existing && !existing.error ? existing : null;
    const own = current && setupConnectors().some((n) => n.type === connectorType(current)) ? connectorType(current) : undefined;
    const notifier = setupConnector(fixed || typedConnector || own);
    const useHeader = notifier.type === DEFAULT_CONNECTOR ? header ?? (current && connectorType(current) === DEFAULT_CONNECTOR ? current.header : null) ?? DEFAULT_KEY_HEADER : undefined;
    return { notifier, useHeader };
  }

  return {
    /** The connector fixed for this page (--connector, or grokbot for a --header), or null (the page then offers the choice). */
    fixedConnector() {
      return fixed ? setupConnector(fixed).type : null;
    },

    /** The connector a bot's own page starts on: the fixed one, else the bot's own, else grokbot. */
    pageConnector() {
      const existing = bot ? findBotConfig(readNotifyConfig(deps), bot) : null;
      return chooseConnector(undefined, existing).notifier.type;
    },

    /**
     * Save the bot's webhook (under its agent ID) and its display name, through the chosen connector (chooseConnector).
     */
    save({ bot: typedBot, name: typedName, url, key, connector: typedConnector } = {}) {
      // --bot was already checked by the CLI; an ID or name typed on the page is checked here.
      const id = pageBotId(bot, typedBot);
      const name = pageBotName(id, typedName, deps);
      const { notifier, useHeader } = chooseConnector(typedConnector, findBotConfig(readNotifyConfig(deps), id));
      const described = setBotNotifyConfig(id, { url, key, header: useHeader, connector: notifier.type }, deps);
      setBotName(id, name, deps);
      return { bot: id, name, ...(notifier.type === DEFAULT_CONNECTOR ? {} : { connector: notifier.type }), urlHost: described.urlHost ?? null, header: described.header, ...("keySet" in described ? { keySet: Boolean(described.keySet) } : { secretSet: Boolean(described.secretSet) }) };
    },

    /**
     * Send a synthetic test wake through the connector using the unsaved form values; never saves anything.
     * Returns { ok, message } — always resolves, never throws. The key never appears in the result.
     * `deps.deliver(wake, entry, opts)` replaces the connector's deliver (for tests); `deps.now` supplies the clock.
     */
    async sendTest({ bot: typedBot, url, key, connector: typedConnector } = {}, localDeps = {}) {
      const mergedDeps = { ...deps, ...localDeps };
      let id, entry, notifier;
      try {
        id = pageBotId(bot, typedBot);
        const chosen = chooseConnector(typedConnector, findBotConfig(readNotifyConfig(mergedDeps), id));
        notifier = chosen.notifier;
        entry = notifier.fromSetup({ url, key, header: chosen.useHeader });
      } catch (e) {
        return { ok: false, message: redactSecrets(e?.message ?? String(e)) };
      }

      try {
        const now = mergedDeps.now ?? Date.now;
        const deliverFn = mergedDeps.deliver ?? ((wake, e, o) => notifier.deliver(wake, e, o));
        const payload = {
          bot: id,
          threadId: "thread:project:proj_setup_test:th_setup_test",
          title: "Setup test",
          projectId: "proj_setup_test",
          status: "test",
          reason: "test",
          at: new Date(now()).toISOString(),
          message: "This is a test wake from the grokbot-dispatcher setup page.",
        };

        let res;
        try {
          res = await deliverFn(toWake(payload), entry, {
            fetch: mergedDeps.fetch,
            timeoutMs: mergedDeps.deliverTimeoutMs ?? SEND_TEST_TIMEOUT_MS,
            now,
          });
        } catch {
          res = { ok: false, error: "network error" };
        }

        if (res.ok) return { ok: true, message: `Delivered — HTTP ${res.status ?? 200}` };

        let message;
        if (notifier.failureMessage) {
          message = notifier.failureMessage(res, { timeoutMs: mergedDeps.deliverTimeoutMs ?? SEND_TEST_TIMEOUT_MS });
        } else if (res.error === "timeout") {
          message = `The URL did not answer within ${(mergedDeps.deliverTimeoutMs ?? SEND_TEST_TIMEOUT_MS) / 1000} s`;
        } else if (res.error === "network error") {
          message = "The URL could not be reached";
        } else if (res.status === 401 || res.status === 403) {
          message = `The webhook key was rejected (HTTP ${res.status})`;
        } else {
          message = `Delivery failed${res.status ? ` — HTTP ${res.status}` : ""}`;
        }
        return { ok: false, message: redactSecrets(message) };
      } catch (e) {
        return { ok: false, message: redactSecrets(e?.message ?? String(e)) };
      }
    },

    /** The --bot bot's display name (shown on its setup page), or null. */
    botName() {
      return bot ? botDisplayName(bot, deps) : null;
    },

    /**
     * The page's Active and Settled lists: the stored threads (lib/state/thread-store.js) matching every filter,
     * each merged with its backend's live state (lib/sessions/overview.js readLiveThreads, kept LIVE_TTL_MS per
     * backend, so a search never reaches a backend on each keystroke), the most recent first (last activity, else
     * when it settled or last changed). `counts` says how many Active and Settled threads match the same filters,
     * whichever `state` is asked for; `facets` lists the bots and backends the store has, for the page's filters. A
     * bot's page lists only that bot's. `worktreePath`, `branch` and `open` pass through redactSecrets, as the
     * `sessions` command shows them; titles are shown as every command shows them; a webhook key is never read.
     * @param {{ state?: string, q?: string, bot?: string, backend?: string, branch?: string, pr?: string, id?: string, limit?: number }} [query]
     */
    async listThreads({ state, q, bot: wantBot, backend, branch, pr, id, limit } = {}) {
      const names = readBots(deps);
      const nameOf = (botId) => names[String(botId).toLowerCase()]?.name ?? null;
      const scopedBot = bot ?? wantBot;
      const stored = storeListThreads({ bot: scopedBot, backend, branch, pr, idPrefix: id }, deps);
      const reads = await liveReads([...new Set(stored.map((r) => r.backend))]);
      const takeovers = readTakeovers(deps).threads;
      // Searched after the live merge: a row is found by what it shows (a title renamed in the app, say).
      const matched = stored.map((r) => ({ r, live: liveFields(r, reads.get(r.backend), takeovers[r.threadId]) })).filter(({ r, live }) => matchesSearch(r, nameOf(r.bot), live, q));
      const rows = matched.map(({ r, live }) => {
        return {
          threadId: r.threadId,
          state: r.state,
          bot: r.bot,
          botName: nameOf(r.bot),
          backend: r.backend,
          title: live.title,
          projectTitle: r.projectTitle ?? null,
          model: r.model ?? null,
          status: live.status,
          runStatus: live.runStatus,
          takeover: live.takeover,
          pending: pendingMove(r.state, live.liveSettled),
          // Settle and Reactivate need the backend's organize group (every built-in backend has it).
          canSettle: Boolean(findBackend(r.backend)?.organize),
          branch: live.branch,
          worktreePath: live.worktreePath,
          prUrls: Array.isArray(r.prUrls) ? r.prUrls.filter((u) => typeof u === "string") : [],
          open: live.open,
          appLink: live.appLink,
          remoteControl: live.remoteControl ?? null,
          createdAt: r.createdAt ?? null,
          settledAt: r.settledAt ?? null,
          note: r.settledNote ?? null,
          lastActivityAt: activityOf({ ...r, lastActivityAt: live.lastActivityAt }) || null,
        };
      });
      const counts = { active: 0, settled: 0 };
      for (const r of rows) if (r.state in counts) counts[r.state]++;
      const wanted = state === "active" || state === "settled" ? rows.filter((r) => r.state === state) : rows;
      wanted.sort((a, b) => String(activityOf(b)).localeCompare(String(activityOf(a))) || a.threadId.localeCompare(b.threadId));
      const max = Math.min(Number.isInteger(limit) && limit > 0 ? limit : MAX_THREADS, MAX_THREADS);
      const warnings = [...new Set([...reads.values()].flatMap((r) => r.warnings))];
      return { threads: wanted.slice(0, max), total: wanted.length, counts, facets: facets(bot, nameOf), ...(warnings.length ? { warnings } : {}) };
    },

    /** Gather current status: watcher, every backend's status, each bot's connector info, the settings. Injectable. */
    gatherStatus() {
      return gatherStatusImpl(deps, control);
    },

    /**
     * The Config tab's watcher buttons (`POST /api/watcher`): `start`, `stop`, `update` or `check`, one at a time, as
     * lib/setup-ui/watcher-control.js runs them. Resolves `{ action, state, message, ... }`; throws for an unknown
     * action, one while another runs (`watcher-busy`), or on a bot's own page.
     */
    watcherAction({ action } = {}) {
      if (!control) throw new Error("The watcher buttons are on the status page only");
      return control.run({ action });
    },

    /**
     * Run one row action on each of `threadIds` (the page's row buttons and its bulk Settle / Reactivate): `settle`
     * and `unsettle` as the `settle` / `unsettle` commands run them (organizeThread), `takeover` and `handback` as
     * theirs do (takeoverThread), each for the bot whose thread it is (its record in the thread store). On a bot's
     * own page only that bot's threads. The watcher is started if it isn't running, as each of those commands starts
     * it: it moves a settled thread to Settled and resumes a thread handed back. Each thread's backend's live read is dropped,
     * so the next list shows what changed. Never throws for one thread (one that fails does not stop the rest): each
     * gets `{ threadId, ok, alreadyDeleted?, alreadyArchived?, error?, code? }`. `alreadyDeleted` / `alreadyArchived`:
     * the backend had deleted or archived the thread, so its settle was done in the store alone (organizeThread);
     * `done` counts those too, `alreadyDeleted` and `alreadyArchived` say how many of each.
     * @param {{ action: string, threadIds: string[] }} input
     * @returns {Promise<{ action: string, results: object[], done: number, alreadyDeleted: number, alreadyArchived: number, failed: number }>}
     */
    async threadAction({ action, threadIds } = {}) {
      if (!THREAD_ACTIONS.includes(action)) throw new Error(`The action is one of ${THREAD_ACTIONS.join(", ")}`);
      const ids = [...new Set((Array.isArray(threadIds) ? threadIds : []).filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))];
      if (!ids.length) throw new Error("No threads given");
      if (ids.length > MAX_ACTION_THREADS) throw new Error(`At most ${MAX_ACTION_THREADS} threads at once`);
      const results = await mapLimited(ids, deps.actionConcurrency ?? ACTION_CONCURRENCY, async (threadId) => {
        const rec = getThread(threadId, deps);
        if (!rec || (bot && rec.bot.toLowerCase() !== String(bot).toLowerCase())) return { threadId, ok: false, error: "Not a thread the thread store has" };
        try {
          const run = ORGANIZE_ACTIONS.includes(action) ? organizeThread : takeoverThread;
          const out = await (deps.runThreadAction ?? run)({ bot: rec.bot, thread: threadId, action }, deps);
          liveCache.delete(rec.backend);
          return { threadId, ok: true, ...(out?.alreadyDeleted ? { alreadyDeleted: true } : {}), ...(out?.alreadyArchived ? { alreadyArchived: true } : {}) };
        } catch (e) {
          return { threadId, ok: false, error: redactSecrets(e?.message ?? String(e)), ...(typeof e?.code === "string" ? { code: e.code } : {}) };
        }
      });
      const done = results.filter((r) => r.ok).length;
      const alreadyDeleted = results.filter((r) => r.alreadyDeleted).length;
      const alreadyArchived = results.filter((r) => r.alreadyArchived).length;
      if (done - alreadyDeleted - alreadyArchived) (deps.ensureWatcher ?? ensureWatcherRunning)();
      return { action, results, done, alreadyDeleted, alreadyArchived, failed: results.length - done };
    },

    /** Set the merge method `merge` uses when given no `--method` (the Config tab); null: back to the default. */
    setMergeMethod({ method } = {}) {
      const value = method === null || method === "" || method === undefined ? null : method;
      return { method: setMergeMethod(value, { settingsFile: deps.settingsFile }), set: value !== null };
    },

    /** Turn the claude backend's Remote Control opt-in on or off (the setup page's checkbox). Returns `{ enabled }`. */
    setRemoteControl({ on } = {}) {
      const enabled = (deps.setClaudeRemoteControl ?? setClaudeRemoteControl)(Boolean(on), { settingsFile: deps.settingsFile });
      return { enabled };
    },
  };
}
