import path from "node:path";
import { DEFAULT_KEY_HEADER, findBotConfig, readNotifyConfig, setBotNotifyConfig } from "../state/notify-config.js";
import { grokbotNotifier } from "../notifiers/grokbot.js";
import { connectorType, getNotifier, unknownConnectorError } from "../notifiers/index.js";
import { redactSecrets } from "../redact.js";
import { liveFields, readLiveThreads } from "../sessions/overview.js";
import { claudeRemoteControlEnabled, readSettings, setClaudeRemoteControl } from "../state/settings.js";
import { toWake } from "../wake/format.js";
import { watcherStatus as defaultWatcherStatus } from "../watcher/supervisor.js";
import { openWorker } from "../backend/index.js";
import { botDisplayName, parseBotId, readBots, setBotName, validateBotName } from "../state/bots.js";
import { listThreads as storeListThreads, storeSummary } from "../state/thread-store.js";
import { readTakeovers } from "../state/takeover-store.js";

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

/** How long gatherStatus waits for the backend to answer. */
export const GATHER_BACKEND_TIMEOUT_MS = 3_000;

/**
 * How long one backend's live read (lib/sessions/overview.js readLiveThreads) serves the page's thread lists: a
 * search typed on the page asks again on every pause, and none of those should reach a backend each time.
 */
export const LIVE_TTL_MS = 5_000;

/** How long one `GET /api/threads` waits for a backend's live read before it answers without it. */
export const LIVE_READ_WAIT_MS = 8_000;

/** The most threads one `GET /api/threads` returns (the page asks for fewer; the counts are always whole). */
export const MAX_THREADS = 500;

/**
 * The backend's reachability (its `health.ping`): { name, label, reachable, status?, error? }. Never throws:
 * a backend that can't be selected or has no ping says so in `error`.
 */
async function backendHealth(deps) {
  let worker;
  try {
    worker = openWorker({ backend: deps.backend, env: deps.env });
  } catch (e) {
    return { name: null, label: "Backend", reachable: false, error: e?.code === "unknown-backend" ? "unknown-backend" : "unavailable" };
  }
  if (!worker.supports("health")) return { name: worker.backend, label: worker.backend, reachable: false, error: "unsupported" };
  try {
    const got = await worker.health.ping({ timeoutMs: deps.backendTimeoutMs ?? GATHER_BACKEND_TIMEOUT_MS });
    return { name: worker.backend, label: worker.backend, ...got };
  } catch {
    return { name: worker.backend, label: worker.backend, reachable: false, error: "unreachable" };
  }
}

/**
 * Gather current status: watcher state, the backend's reachability, each configured bot's connector info and the
 * claude backend's Remote Control opt-in (the page's header and Config tab; its thread lists are listThreads').
 * Pure and injectable: all I/O goes through deps (watcherStatus, backend, configFile, settingsFile). Never includes
 * the webhook key in its output.
 */
async function gatherStatusImpl(deps) {
  const getWatcher = deps.watcherStatus ?? defaultWatcherStatus;
  // Watcher state.
  const watcher = getWatcher(deps);
  const backend = await backendHealth(deps);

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

  const claudeRemoteControl = claudeRemoteControlEnabled((deps.readSettings ?? readSettings)(deps.settingsFile));

  return { watcher, backend, bots, claudeRemoteControl };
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
export function createSetupActions({ bot = null, header = null } = {}, givenDeps = {}) {
  // bots.json sits next to notify.json in the data folder: a page given its own notify.json keeps names beside it.
  const deps = givenDeps.configFile && !givenDeps.botsFile ? { ...givenDeps, botsFile: path.join(path.dirname(givenDeps.configFile), "bots.json") } : givenDeps;
  const now = deps.now ?? Date.now;
  /** backend -> { at, read }: each backend's last finished live read, fresh for LIVE_TTL_MS from when it finished. */
  const liveCache = new Map();
  /** backend -> the live read on its way: one per backend at a time, shared by every request however long it takes. */
  const inflight = new Map();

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

  return {
    /**
     * Save the bot's webhook (under its agent ID) and its display name. The header is --header, else the one the
     * bot already uses, else the default, so a save from the page doesn't reset a header set with `notify set --header`.
     */
    save({ bot: typedBot, name: typedName, url, key } = {}) {
      // --bot was already checked by the CLI; an ID or name typed on the page is checked here.
      const id = pageBotId(bot, typedBot);
      const name = pageBotName(id, typedName, deps);
      const existing = findBotConfig(readNotifyConfig(deps), id);
      const useHeader = header ?? (existing && !existing.error ? existing.header : null) ?? DEFAULT_KEY_HEADER;
      const described = setBotNotifyConfig(id, { url, key, header: useHeader }, deps);
      setBotName(id, name, deps);
      return { bot: id, name, urlHost: described.urlHost ?? null, header: described.header, keySet: Boolean(described.keySet) };
    },

    /**
     * Send a synthetic test wake through the connector using the unsaved form values; never saves anything.
     * Returns { ok, message } — always resolves, never throws. The key never appears in the result.
     * `deps.deliver(wake, entry, opts)` replaces grokbotNotifier.deliver (for tests); `deps.now` supplies the clock.
     */
    async sendTest({ bot: typedBot, url, key } = {}, localDeps = {}) {
      const mergedDeps = { ...deps, ...localDeps };
      let id, entry;
      try {
        id = pageBotId(bot, typedBot);
        const existing = findBotConfig(readNotifyConfig(mergedDeps), id);
        const useHeader = header ?? (existing && !existing.error ? existing.header : null) ?? DEFAULT_KEY_HEADER;
        entry = grokbotNotifier.normalizeConfig({ url, key, header: useHeader });
      } catch (e) {
        return { ok: false, message: redactSecrets(e?.message ?? String(e)) };
      }

      try {
        const now = mergedDeps.now ?? Date.now;
        const deliverFn = mergedDeps.deliver ?? ((wake, e, o) => grokbotNotifier.deliver(wake, e, o));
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
          });
        } catch {
          res = { ok: false, error: "network error" };
        }

        if (res.ok) return { ok: true, message: `Delivered — HTTP ${res.status ?? 200}` };

        let message;
        if (res.error === "timeout") {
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
          branch: live.branch,
          worktreePath: live.worktreePath,
          prUrls: Array.isArray(r.prUrls) ? r.prUrls.filter((u) => typeof u === "string") : [],
          open: live.open,
          appLink: live.appLink,
          createdAt: r.createdAt ?? null,
          settledAt: r.settledAt ?? null,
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

    /** Gather current status: watcher, the backend's reachability, and each bot's connector info. Pure and injectable. */
    gatherStatus() {
      return gatherStatusImpl(deps);
    },

    /** Turn the claude backend's Remote Control opt-in on or off (the setup page's checkbox). Returns `{ enabled }`. */
    setRemoteControl({ on } = {}) {
      const enabled = (deps.setClaudeRemoteControl ?? setClaudeRemoteControl)(Boolean(on), { settingsFile: deps.settingsFile });
      return { enabled };
    },
  };
}
