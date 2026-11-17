import { grokbotNotifier } from "./grokbot.js";
import { openbotNotifier } from "./openbot.js";

/**
 * Lead-side connectors: how a wake reaches a bot. A bot's entry in notify.json names one with `type`
 * (left out: `grokbot`, so configs from before connectors keep working unchanged).
 *
 * Contract (`assertNotifier` below checks it; lib/notifiers/grokbot.js is the reference connector):
 *   type                    the `type` value in notify.json
 *   wakeVersions            wake format versions it reads (lib/wake/format.js)
 *   normalizeConfig(raw)    validated config for delivery; throws when unusable (never with a secret in the message)
 *   describe(config)        safe fields for `notify list` / `notify set` / `notify test`; never a secret
 *   deliver(wake, config, deps) -> Promise<{ ok: true, status? } | { ok: false, retryable: boolean, status?, error }>
 *                           one attempt; `error` is a short fixed text (it is logged); never throws on purpose
 * For a connector the setup page and `notify set` can configure (setupConnectors lists them): `setup` ({ label,
 * secretLabel, secretPlaceholder, secretPrompt, hint, savedText }: the words the page and prompt use; `header: true` for
 * one that sends its secret in a header the user may name with `--header`), `fromSetup({ url,
 * key, header })` (the pasted values as a validated config) and `failureMessage(result)` (what a failed test with a
 * status says). `deps` may carry `deliveryScope`: a string a connector that deduplicates folds into its delivery id
 * (`notify test` sets one, so a test never counts as the real delivery of a wake).
 * Retries, re-sends, holds and back-off are the watcher's (lib/notify-send.js, lib/watcher/core/), never a connector's.
 */
export const DEFAULT_CONNECTOR = "grokbot";

/** Throws unless `notifier` has the contract's shape. */
export function assertNotifier(notifier) {
  const ok =
    notifier &&
    typeof notifier.type === "string" &&
    /^[a-z][a-z0-9-]*$/.test(notifier.type) &&
    Array.isArray(notifier.wakeVersions) &&
    notifier.wakeVersions.length > 0 &&
    notifier.wakeVersions.every(Number.isInteger) &&
    ["normalizeConfig", "describe", "deliver"].every((fn) => typeof notifier[fn] === "function");
  if (!ok) throw new Error("A connector needs a lower-case type, wakeVersions, and normalizeConfig/describe/deliver");
  return notifier;
}

/** The connectors `notify set` and the setup page can configure, grokbot first (the default). */
export function setupConnectors() {
  return [...CONNECTORS.values()].filter((n) => n.setup && typeof n.fromSetup === "function" && typeof n.failureMessage === "function");
}

/** The connectors that take a `--header` (`setup.header`). */
export const headerConnectors = () => setupConnectors().filter((n) => n.setup.header === true);

/**
 * The connector a setup names (`--connector`, the page's choice): `grokbot` when left out. Throws, listing the ones
 * that can be set up, for anything else, and for a `--header` given with a connector that takes none.
 */
export function setupConnector(raw, { header } = {}) {
  const notifier = getNotifier(connectorType({ type: raw }));
  const choices = setupConnectors();
  if (!notifier || !choices.includes(notifier)) throw new Error(`Unknown connector (--connector takes: ${choices.map((n) => n.type).join(", ")})`);
  if (header && notifier.setup.header !== true) throw new Error(`--header is for the ${headerConnectors().map((n) => n.type).join(", ")} connector`);
  return notifier;
}

/** The connector a bot's saved entry uses, when a setup can configure it; else undefined. */
function ownSetupConnector(entry) {
  if (!entry || entry.error) return undefined;
  const type = connectorType(entry);
  return setupConnectors().some((n) => n.type === type) ? type : undefined;
}

/** The connector a setup names outright: `--connector`, else, with a `--header`, the one that takes it; else null. */
export function namedSetupConnector({ connector, header } = {}) {
  return connector || (header ? headerConnectors()[0]?.type : null) || null;
}

/**
 * The connector and header a save uses (`notify set` and the setup page alike). Connector: the one named
 * (namedSetupConnector, the page's choice), else the one the bot already has (when a setup can configure it), else
 * grokbot. Header (only for a connector that takes one): `--header`, else, with `keepHeader` (the setup page), the
 * one the bot already uses, else the connector's own default. `notify set` passes `keepHeader: false`: a new key there
 * goes in `Authorization` unless `--header` says otherwise, as it always has.
 */
export function chooseSetupConnector({ connector, header, existing, keepHeader = true } = {}) {
  const own = ownSetupConnector(existing);
  const notifier = setupConnector(namedSetupConnector({ connector, header }) || own, { header });
  const kept = keepHeader && own && getNotifier(own).setup.header === true ? existing.header : undefined;
  return { notifier, header: notifier.setup.header === true ? header ?? kept : undefined };
}

/** Built-in connectors. A new one: a module next to grokbot.js, added here. */
const CONNECTORS = new Map([grokbotNotifier, openbotNotifier].map((n) => [assertNotifier(n).type, n]));

/** Add a connector at run time (tests); returns a function that removes it again. */
export function registerNotifier(notifier) {
  assertNotifier(notifier);
  if (CONNECTORS.has(notifier.type)) throw new Error(`Connector "${notifier.type}" is already registered`);
  CONNECTORS.set(notifier.type, notifier);
  return () => {
    if (CONNECTORS.get(notifier.type) === notifier) CONNECTORS.delete(notifier.type);
  };
}

export function knownConnectors() {
  return [...CONNECTORS.keys()];
}

/** The connector type an entry names (`type` left out or blank: the default), lower-cased. */
export function connectorType(entry) {
  const raw = entry?.type;
  if (raw === undefined || raw === null) return DEFAULT_CONNECTOR;
  if (typeof raw !== "string") return null;
  return raw.trim().toLowerCase() || DEFAULT_CONNECTOR;
}

export function getNotifier(type) {
  return (typeof type === "string" && CONNECTORS.get(type)) || null;
}

/** Why an entry's connector can't be used, for the log and `notify test`. Shows at most 40 safe characters of the type. */
export function unknownConnectorError(entry) {
  const raw = entry?.type;
  const shown = typeof raw === "string" ? raw.replace(/[^\w.-]/g, "?").slice(0, 40) : typeof raw;
  return `unknown connector type "${shown}" (known: ${knownConnectors().join(", ")})`;
}
