import path from "node:path";
import { DEFAULT_KEY_HEADER, findBotConfig, readNotifyConfig, setBotNotifyConfig } from "../state/notify-config.js";
import { grokbotNotifier } from "../notifiers/grokbot.js";
import { connectorType, getNotifier, unknownConnectorError } from "../notifiers/index.js";
import { redactSecrets } from "../redact.js";
import { listSessionOverview } from "../sessions/overview.js";
import { claudeRemoteControlEnabled, readSettings, setClaudeRemoteControl } from "../state/settings.js";
import { toWake } from "../wake/format.js";
import { watcherStatus as defaultWatcherStatus } from "../watcher/supervisor.js";
import { openWorker } from "../backend/index.js";
import { botDisplayName, parseBotId, readBots, setBotName, validateBotName } from "../state/bots.js";
import { listThreads as storeListThreads } from "../state/thread-store.js";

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
 * Gather current status: watcher state, the backend's reachability, each configured bot's connector info, every
 * bot's sessions across backends (lib/sessions/overview.js, the Sessions section) and the claude backend's Remote
 * Control opt-in. Pure and injectable: all I/O goes through deps (watcherStatus, backend, configFile, settingsFile).
 * Never includes the webhook key in its output; never throws (a sessions read that fails is reported in `warnings`,
 * not as a page error).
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

  const overview = await (deps.listSessionOverview ?? listSessionOverview)({}, deps).catch((e) => ({ rows: [], warnings: [redactSecrets(e?.message ?? String(e))] }));
  const claudeRemoteControl = claudeRemoteControlEnabled((deps.readSettings ?? readSettings)(deps.settingsFile));

  return { watcher, backend, bots, sessions: overview.rows, ...(overview.warnings.length ? { sessionWarnings: overview.warnings } : {}), claudeRemoteControl };
}

/**
 * What the setup page can do. Each action takes plain values and returns a safe result (never the key);
 * `deps` reaches setBotNotifyConfig and readNotifyConfig (configFile, secureSecretFile, ...).
 */
export function createSetupActions({ bot = null, header = null } = {}, givenDeps = {}) {
  // bots.json sits next to notify.json in the data folder: a page given its own notify.json keeps names beside it.
  const deps = givenDeps.configFile && !givenDeps.botsFile ? { ...givenDeps, botsFile: path.join(path.dirname(givenDeps.configFile), "bots.json") } : givenDeps;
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
     * The stored threads (lib/state/thread-store.js) for the page's Active and Settled lists and their search, newest
     * first, with how many each state has under the same filters. A bot's page lists only that bot's. Nothing asks a
     * backend. `worktreePath` and `branch` pass through redactSecrets, as in the Sessions list; titles are shown as
     * every command shows them.
     * @param {{ state?: string, q?: string, bot?: string, backend?: string, branch?: string, pr?: string, id?: string, limit?: number }} [query]
     */
    listThreads({ state, q, bot: wantBot, backend, branch, pr, id, limit } = {}) {
      const list = deps.listThreads ?? storeListThreads;
      const filter = { text: q, bot: bot ?? wantBot, backend, branch, pr, idPrefix: id };
      const names = readBots(deps);
      const threads = list({ ...filter, state, limit, newestFirst: true }).map((r) => ({
        threadId: r.threadId,
        state: r.state,
        bot: r.bot,
        botName: names[r.bot]?.name ?? null,
        backend: r.backend,
        title: r.title ?? null,
        projectTitle: r.projectTitle ?? null,
        model: r.model ?? null,
        branch: r.branch ? redactSecrets(r.branch) : null,
        worktreePath: r.worktreePath ? redactSecrets(r.worktreePath) : null,
        prUrls: Array.isArray(r.prUrls) ? r.prUrls : [],
        createdAt: r.createdAt ?? null,
        settledAt: r.settledAt ?? null,
      }));
      const counts = { active: list({ ...filter, state: "active" }).length, settled: list({ ...filter, state: "settled" }).length };
      return { threads, counts };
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
