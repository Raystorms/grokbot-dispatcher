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
 *   deliver(wake, config, deps) -> Promise<{ ok: true, status? } | { ok: false, retryable: boolean, status?, error, responseBody? }>
 *                           one attempt; `error` is a short fixed text (it is logged) and `responseBody` what a failing
 *                           answer said, made safe to log (failureBody, failure-body.js); never throws on purpose
 * For a connector the setup page and `notify set` can configure (setupConnectors lists them): `setup` ({ label,
 * secretLabel, secretPlaceholder, secretPrompt, hint, savedText }: the words the page and prompt use; `header: true` for
 * one that sends its secret in a header the user may name with `--header`; `sign`: the schemes it can sign with,
 * `--sign`, and `signSecretPrompt`, the prompt for that secret), `fromSetup({ url,
 * key, header, sign })` (the pasted values as a validated config) and `failureMessage(result)` (what a failed test with a
 * status says). `deps` may carry `deliveryScope`: a string a connector that deduplicates folds into its delivery id
 * (`notify test` sets one, so a test never counts as the real delivery of a wake).
 * Retries, re-sends, holds and back-off are the watcher's (lib/notify-send.js, lib/watcher/core/), never a connector's.
 */
export const DEFAULT_CONNECTOR = "grokbot";

/** Throws unless `notifier` has the contract's shape. */
function assertNotifier(notifier) {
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

/** The connectors that take a `--header` (`setup.header`), and those that take a `--sign` (`setup.sign`). */
const headerConnectors = () => setupConnectors().filter((n) => n.setup.header === true);
const signConnectors = () => setupConnectors().filter((n) => n.setup.sign);
const typesOf = (notifiers) => notifiers.map((n) => n.type).join(", ");

/**
 * The connector a setup names (`--connector`, the page's choice): `grokbot` when left out. Throws, listing the ones
 * that can be set up, for anything else, and for a `--header` or `--sign` given with a connector that takes none.
 */
export function setupConnector(raw, { header, sign } = {}) {
  const notifier = getNotifier(connectorType({ type: raw }));
  const choices = setupConnectors();
  if (!notifier || !choices.includes(notifier)) throw new Error(`Unknown connector (--connector takes: ${typesOf(choices)})`);
  if (header && notifier.setup.header !== true) throw new Error(`--header is for the ${typesOf(headerConnectors())} connector`);
  if (sign !== undefined && !notifier.setup.sign) throw new Error(`--sign is for the ${typesOf(signConnectors())} connector`);
  if (sign !== undefined && !notifier.setup.sign.includes(sign)) throw new Error(`Unknown signing scheme (--sign takes: ${notifier.setup.sign.join(", ")})`);
  return notifier;
}

/** The connector a bot's saved entry uses, when a setup can configure it; else undefined. */
function ownSetupConnector(entry) {
  if (!entry || entry.error) return undefined;
  const type = connectorType(entry);
  return setupConnectors().some((n) => n.type === type) ? type : undefined;
}

/** The connector a setup names outright: `--connector`, else, with a `--header` or `--sign`, the one that takes it; else null. */
export function namedSetupConnector({ connector, header, sign } = {}) {
  return connector || (header ? headerConnectors()[0]?.type : null) || (sign ? signConnectors()[0]?.type : null) || null;
}

/**
 * The connector, header and signing scheme a save uses (`notify set` and the setup page alike). Connector: the one named
 * (namedSetupConnector, the page's choice), else the one the bot already has (when a setup can configure it), else
 * grokbot. Header (only for a connector that takes one): `--header`, else, with `keepHeader` (the setup page), the
 * one the bot already uses, else the connector's own default. `notify set` passes `keepHeader: false`: a new key there
 * goes in `Authorization` unless `--header` says otherwise, as it always has. Signing scheme: `--sign`, else, with no
 * connector named, the one the bot already signs with. A header stays with what it carries: a signature's is kept while
 * the bot goes on signing, and never for a key.
 */
export function chooseSetupConnector({ connector, header, sign, existing, keepHeader = true } = {}) {
  const own = ownSetupConnector(existing);
  const scheme = sign ?? (connector ? undefined : existing?.sign);
  const notifier = setupConnector(namedSetupConnector({ connector, header, sign: scheme }) || own, { header, sign: scheme });
  const keeps = own && existing.sign === scheme && (scheme || keepHeader) && getNotifier(own).setup.header === true;
  return { notifier, header: notifier.setup.header === true ? header ?? (keeps ? existing.header : undefined) : undefined, sign: scheme };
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
