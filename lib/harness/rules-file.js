import path from "node:path";
import { fileURLToPath } from "node:url";
import { fleetRulesPath } from "../paths.js";
import { readText } from "../json-store.js";

/**
 * The rules files, read and checked. Three of them, all in one format:
 * - `config/harness-rules.json` in this repo: the generic rules every fleet gets;
 * - `~/.grokbot-dispatcher/harness-rules.json`: the fleet's own on this device;
 * - `.grokbot-dispatcher/rules.json` in a repository's root: that repository's.
 *
 * `{ "rules": [...], "guards": [...], "merge": "lead", "off": ["id"] }`. A rule puts `text` in front of the thread when one
 * of its triggers happens; a guard stops the action and gives its `reason`. An entry with a mistake is left out and
 * reported (`problems`); the rest of the file still counts.
 */

const SHIPPED = fileURLToPath(new URL("../../config/harness-rules.json", import.meta.url));
/** A repository's own file, from its root. */
export const REPO_RULES = ".grokbot-dispatcher/rules.json";

/** What makes an entry apply: at least one of these, and any one of them is enough. */
const TRIGGERS = ["start", "prompt", "command", "edit", "commit"];
/** What must also hold: every one given. `args` and `argsNot` test the words after a matched command. */
const CONDITIONS = ["args", "argsNot", "branch", "repoHas", "platform"];
const RULE_FIELDS = new Set(["id", "text", "before", ...TRIGGERS, ...CONDITIONS]);
const GUARD_FIELDS = new Set(["id", "reason", "instead", "allow", ...TRIGGERS.slice(2), ...CONDITIONS]);
const FILE_FIELDS = new Set(["$schema", "about", "rules", "guards", "merge", "off"]);

/** Fields whose values are regular expressions, and the flags they get. */
const PATTERNS = { prompt: "i", args: "", argsNot: "" };
const PLATFORMS = { windows: "win32", mac: "darwin", macos: "darwin", win32: "win32", darwin: "darwin", linux: "linux" };
const ID_RE = /^[a-z][a-z0-9-]{1,48}$/;

const list = (v) => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);

/** An entry with its lists made lists and its patterns compiled; throws an Error saying what is wrong with it. */
function readEntry(raw, fields, textField) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("is not an object");
  if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) throw new Error("needs an `id` of lower-case letters, digits and -");
  const unknown = Object.keys(raw).find((k) => !fields.has(k));
  if (unknown) throw new Error(`has an unknown field \`${unknown}\``);
  if (typeof raw[textField] !== "string" || !raw[textField].trim()) throw new Error(`needs a \`${textField}\``);
  const entry = { ...raw, [textField]: raw[textField].trim() };
  for (const key of [...TRIGGERS.slice(1), ...CONDITIONS]) {
    if (raw[key] === undefined) continue;
    const values = list(raw[key]);
    if (!values.length || values.some((v) => typeof v !== "string")) throw new Error(`\`${key}\` takes a string or a list of them`);
    entry[key] = Object.hasOwn(PATTERNS, key) ? values.map((v) => compile(key, v)) : values;
  }
  if (entry.platform) {
    entry.platform = entry.platform.map((p) => PLATFORMS[p.toLowerCase()]);
    if (entry.platform.includes(undefined)) throw new Error("`platform` takes windows, mac or linux");
  }
  if (!TRIGGERS.some((t) => (t === "start" ? entry.start === true : entry[t]))) {
    throw new Error(`needs a trigger: ${TRIGGERS.filter((t) => fields.has(t)).map((t) => `\`${t}\``).join(", ")}`);
  }
  if ((entry.args || entry.argsNot) && !entry.command) throw new Error("`args` and `argsNot` need a `command`");
  return entry;
}

function compile(key, source) {
  try {
    return new RegExp(source, PATTERNS[key]);
  } catch (e) {
    throw new Error(`\`${key}\` is not a regular expression: ${e.message}`);
  }
}

function readGuard(raw) {
  const guard = readEntry(raw, GUARD_FIELDS, "reason");
  if (guard.instead !== undefined && (typeof guard.instead !== "string" || !guard.instead.trim())) throw new Error("`instead` takes a text");
  if (guard.allow !== undefined && !["self", "owner"].includes(guard.allow)) throw new Error("`allow` takes self or owner");
  return guard;
}

/**
 * A rules file's text as `{ rules, guards, merge, off, problems }`.
 * @param {string} text
 * @param {{ fleet?: boolean }} [opts] `fleet`: one of the fleet's files, which may turn things `off`
 */
export function parseRules(text, { fleet = false } = {}) {
  const out = { rules: [], guards: [], merge: null, off: [], problems: [] };
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    out.problems.push(`is not valid JSON: ${e.message}`);
    return out;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    out.problems.push("is not a JSON object");
    return out;
  }
  for (const key of Object.keys(data)) if (!FILE_FIELDS.has(key)) out.problems.push(`has an unknown field \`${key}\``);
  const ids = new Set();
  const take = (key, read) => {
    if (data[key] !== undefined && !Array.isArray(data[key])) out.problems.push(`\`${key}\` is not a list`);
    for (const [i, raw] of (Array.isArray(data[key]) ? data[key] : []).entries()) {
      const name = `${key}[${i}]${typeof raw?.id === "string" ? ` (${raw.id})` : ""}`;
      try {
        const entry = read(raw);
        if (ids.has(entry.id)) throw new Error("repeats an `id`");
        ids.add(entry.id);
        out[key].push(entry);
      } catch (e) {
        out.problems.push(`${name} ${e.message}`);
      }
    }
  };
  take("rules", (raw) => readEntry(raw, RULE_FIELDS, "text"));
  take("guards", readGuard);
  if (data.merge !== undefined) {
    if (data.merge === "lead") out.merge = "lead";
    else out.problems.push("`merge` takes only \"lead\"");
  }
  if (data.off !== undefined) {
    if (fleet && Array.isArray(data.off)) out.off = data.off.filter((id) => typeof id === "string");
    else out.problems.push(fleet ? "`off` is not a list" : "`off` belongs in the fleet's file: a repository can't turn a fleet guard off");
  }
  return out;
}

/** A rules file read from disk, with its `file`; null when there is none. */
export function readRulesFile(file, opts) {
  const text = readText(file);
  return text === null ? null : { file, ...parseRules(text, opts) };
}

/** The fleet's files that exist: the shipped one, then this device's own. */
export function fleetFiles({ shipped = SHIPPED, own = fleetRulesPath() } = {}) {
  return [readRulesFile(shipped, { fleet: true }), readRulesFile(own, { fleet: true })].filter(Boolean);
}

/**
 * A repository's own file: the checkout's, else (a worktree on a branch from before the file) its main checkout's. Null
 * when neither has one.
 */
export function repoFile(checkout) {
  const roots = [checkout.root, ...(checkout.main && checkout.main !== checkout.root ? [checkout.main] : [])];
  for (const root of roots) {
    const found = readRulesFile(path.join(root, REPO_RULES));
    if (found) return found;
  }
  return null;
}
