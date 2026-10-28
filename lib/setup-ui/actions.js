import { DEFAULT_KEY_HEADER, findBotConfig, readNotifyConfig, setBotNotifyConfig } from "../notify-config.js";
import { grokbotNotifier } from "../notifiers/grokbot.js";
import { connectorType, getNotifier, unknownConnectorError } from "../notifiers/index.js";
import { redactSecrets } from "../cli/output.js";
import { toWake, WAKE_FORMAT_VERSION } from "../wake/format.js";
import { watcherStatus as defaultWatcherStatus } from "../watcher/supervisor.js";
import { readServerRuntime as defaultReadServerRuntime } from "../backend/t3/config.js";

/** A bot name typed on the page (no --bot): it names files in the data folder, so no separators or dots-only names. */
const BOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function validateBotName(raw) {
  const name = String(raw ?? "").trim();
  if (!BOT_NAME_RE.test(name)) throw new Error("Bot name must be 1-64 letters, digits, '.', '_' or '-', starting with a letter or digit");
  return name;
}

/** How long sendTest waits for the webhook to answer. */
export const SEND_TEST_TIMEOUT_MS = 10_000;

/** How long gatherStatus waits for T3 to answer. */
export const GATHER_T3_TIMEOUT_MS = 3_000;

/**
 * Gather current status: watcher state, T3 reachability, and each configured bot's connector info.
 * Pure and injectable: all I/O goes through deps (watcherStatus, readServerRuntime, fetch, configFile).
 * Never includes the webhook key in its output.
 */
async function gatherStatusImpl(deps) {
  const getWatcher = deps.watcherStatus ?? defaultWatcherStatus;
  const getRt = deps.readServerRuntime ?? defaultReadServerRuntime;
  const fetchFn = deps.fetch ?? fetch;
  const t3TimeoutMs = deps.t3TimeoutMs ?? GATHER_T3_TIMEOUT_MS;

  // Watcher state.
  const watcher = getWatcher(deps);

  // T3 reachability: any HTTP response means T3 is running; connection error or timeout means not.
  let t3;
  try {
    const rt = getRt();
    try {
      const res = await fetchFn(`${rt.baseUrl}/api/orchestration/shell`, {
        signal: AbortSignal.timeout(t3TimeoutMs),
        redirect: "manual",
        headers: { Accept: "application/json" },
      });
      t3 = { reachable: true, status: res.status };
    } catch (e) {
      t3 = { reachable: false, error: e?.name === "TimeoutError" ? "timeout" : "unreachable" };
    }
  } catch {
    // readServerRuntime threw: T3 is not installed on this machine.
    t3 = { reachable: false, error: "not-installed" };
  }

  // Configured bots and their connectors; the key is never included.
  const config = readNotifyConfig(deps);
  const bots = Object.entries(config.bots ?? {}).map(([name, entry]) => {
    const type = connectorType(entry);
    const notifier = getNotifier(type);
    if (!notifier) {
      return { bot: name, connector: type, error: entry.error ?? unknownConnectorError(entry) };
    }
    return { bot: name, connector: type, ...notifier.describe(entry) };
  });

  return { watcher, t3, bots };
}

/**
 * What the setup page can do. Each action takes plain values and returns a safe result (never the key);
 * `deps` reaches setBotNotifyConfig and readNotifyConfig (configFile, secureSecretFile, ...).
 */
export function createSetupActions({ bot = null, header = null } = {}, deps = {}) {
  return {
    /**
     * Save the bot's webhook. The header is --header, else the one the bot already uses, else the default,
     * so a save from the page doesn't reset a header set with `notify set --header`.
     */
    save({ bot: typedBot, url, key } = {}) {
      // --bot is taken as given, as `notify set --bot` takes it; only a name typed on the page is checked.
      const name = bot ?? validateBotName(typedBot);
      const existing = findBotConfig(readNotifyConfig(deps), name);
      const useHeader = header ?? (existing && !existing.error ? existing.header : null) ?? DEFAULT_KEY_HEADER;
      const described = setBotNotifyConfig(name, { url, key, header: useHeader }, deps);
      return { bot: name, urlHost: described.urlHost ?? null, header: described.header, keySet: Boolean(described.keySet) };
    },

    /**
     * Send a synthetic test wake through the connector using the unsaved form values; never saves anything.
     * Returns { ok, message } — always resolves, never throws. The key never appears in the result.
     * `deps.deliver(wake, entry, opts)` replaces grokbotNotifier.deliver (for tests); `deps.now` supplies the clock.
     */
    async sendTest({ bot: typedBot, url, key } = {}, localDeps = {}) {
      const mergedDeps = { ...deps, ...localDeps };
      let name, entry;
      try {
        name = bot ?? validateBotName(typedBot);
        const existing = findBotConfig(readNotifyConfig(mergedDeps), name);
        const useHeader = header ?? (existing && !existing.error ? existing.header : null) ?? DEFAULT_KEY_HEADER;
        entry = grokbotNotifier.normalizeConfig({ url, key, header: useHeader });
      } catch (e) {
        return { ok: false, message: redactSecrets(e?.message ?? String(e)) };
      }

      try {
        const now = mergedDeps.now ?? Date.now;
        const deliverFn = mergedDeps.deliver ?? ((wake, e, o) => grokbotNotifier.deliver(wake, e, o));
        const payload = {
          bot: name,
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

    /** Gather current status: watcher, T3 reachability, and each bot's connector info. Pure and injectable. */
    gatherStatus() {
      return gatherStatusImpl(deps);
    },
  };
}
