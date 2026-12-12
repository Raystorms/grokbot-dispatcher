import { readFileSync } from "node:fs";
import { INSTANCE_ID_RE, pickSettings, readSettings } from "../state/settings.js";
import { redactStrict } from "../redact.js";

/**
 * Defaults, config/pick.json loading, settings.json overrides and flag validation for
 * usage-paced selection (`pick`, and `launch --model auto --difficulty <1-5>`).
 *
 * The default tier and role tables live in `config/pick.json` (not hardcoded in JS) so they
 * can be edited without a release, and can also be overridden per install in `settings.json`
 * under `pick` (`pick.difficulties` / `pick.tiers`, `pick.roles`, `pick.floors`, `pick.tieWindowPercent`), with
 * `pick.blocked` (models the picker never chooses, in place of the defaults) and `pick.accounts` (this machine's
 * accounts: a provider for an instance whose usage doesn't name one, or `enabled: false` to leave one out).
 */

/** Default weekly window length in milliseconds (7 days). */
export const DEFAULT_WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Thread statuses that count as actively working on a provider instance for load tie-breaking. */
export const WORKING_THREAD_STATUSES = Object.freeze(new Set(["running", "starting", "queued"]));

/** Bounded wait for listing live threads for load tie-breaking (falls back to null on failure). */
export const WORKING_THREADS_TIMEOUT_MS = 3000;
/** How long a pick waits for the backend to say which instances it won't start a thread on (its settings, maybe its shell). */
export const INSTANCE_ACCESS_TIMEOUT_MS = 10_000;

/** Valid coding difficulty tiers (1 = lowest, 5 = highest). */
const DIFFICULTY_MIN = 1;
const DIFFICULTY_MAX = 5;

const PICK_CONFIG_URL = new URL("../../config/pick.json", import.meta.url);

function deepFreeze(obj) {
  if (!obj || typeof obj !== "object") return obj;
  Object.freeze(obj);
  for (const v of Object.values(obj)) deepFreeze(v);
  return obj;
}

function loadDefaultPickJson() {
  return JSON.parse(readFileSync(PICK_CONFIG_URL, "utf8"));
}

const RAW_DEFAULT_CONFIG = loadDefaultPickJson();

/** Default 5-hour (session) floor percents from config/pick.json. Overridable via `settings.json` `pick.floors`. */
export const DEFAULT_PICK_FLOORS = deepFreeze({
  default: RAW_DEFAULT_CONFIG.floors.default,
  long: RAW_DEFAULT_CONFIG.floors.long,
  short: RAW_DEFAULT_CONFIG.floors.short,
});

/**
 * Slack difference (in percentage points) within which top candidates tie-break by active
 * thread load (fewest threads working right now on that provider instance).
 */
export const DEFAULT_TIE_WINDOW_PERCENT = RAW_DEFAULT_CONFIG.tieWindowPercent;

/** Default difficulty (1-5) candidate table from config/pick.json. */
export const DEFAULT_PICK_DIFFICULTIES = deepFreeze(RAW_DEFAULT_CONFIG.difficulties);

/** Default named roles (`creative`, `review`) from config/pick.json. */
export const DEFAULT_PICK_ROLES = deepFreeze(RAW_DEFAULT_CONFIG.roles);

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ROLE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DIFFICULTY_KEY_RE = /^[1-5]$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const EFFORT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const WINDOW_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
// Single-line descriptive label: rejects newlines, emails (@), URLs (:), key=value (=) and control chars.
const REVIEW_METHOD_RE = /^[A-Za-z0-9/][A-Za-z0-9 ./()_-]{0,79}$/;

function cleanId(v, re, maxLen = 128) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s.length > maxLen || !re.test(s)) return null;
  if (redactStrict(s) !== s) return null;
  return s;
}

function cleanReviewMethod(v) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || !REVIEW_METHOD_RE.test(s)) return null;
  if (redactStrict(s) !== s) return null;
  return s;
}

function validPercent(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}

/**
 * Validate and normalize one candidate override from `settings.json`.
 * Rejects any entry whose identifiers or `reviewMethod` contain newlines, emails, secrets or
 * unexpected characters so free-form config text can never enter public `pick` output.
 */
function normalizeCandidate(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const instance = cleanId(raw.instance, INSTANCE_ID_RE, 64);
  const model = cleanId(raw.model, MODEL_ID_RE, 128);
  if (!instance || !model) return null;
  let provider = null;
  if (raw.provider !== undefined && raw.provider !== null) {
    provider = cleanId(raw.provider, INSTANCE_ID_RE, 64);
    if (!provider) return null;
  }
  let effort = null;
  if (raw.effort !== undefined && raw.effort !== null) {
    effort = cleanId(raw.effort, EFFORT_RE, 64);
    if (!effort) return null;
  }
  let sessionWindowId = null;
  if (raw.sessionWindowId !== undefined && raw.sessionWindowId !== null) {
    sessionWindowId = cleanId(raw.sessionWindowId, WINDOW_ID_RE, 128);
    if (!sessionWindowId) return null;
  }
  let weeklyWindowId = null;
  if (raw.weeklyWindowId !== undefined && raw.weeklyWindowId !== null) {
    weeklyWindowId = cleanId(raw.weeklyWindowId, WINDOW_ID_RE, 128);
    if (!weeklyWindowId) return null;
  }
  let reviewMethod = null;
  if (raw.reviewMethod !== undefined && raw.reviewMethod !== null) {
    reviewMethod = cleanReviewMethod(raw.reviewMethod);
    if (!reviewMethod) return null;
  }
  const weeklyWindowMs =
    typeof raw.weeklyWindowMs === "number" && Number.isFinite(raw.weeklyWindowMs) && raw.weeklyWindowMs > 0
      ? raw.weeklyWindowMs
      : typeof raw.weeklyWindowDays === "number" && Number.isFinite(raw.weeklyWindowDays) && raw.weeklyWindowDays > 0
        ? raw.weeklyWindowDays * 24 * 60 * 60 * 1000
        : null;
  return {
    instance,
    ...(provider ? { provider } : {}),
    model,
    ...(effort ? { effort } : {}),
    ...(sessionWindowId ? { sessionWindowId } : {}),
    ...(weeklyWindowId ? { weeklyWindowId } : {}),
    ...(weeklyWindowMs ? { weeklyWindowMs } : {}),
    ...(reviewMethod ? { reviewMethod } : {}),
  };
}

/**
 * One `blocked` entry: a model id string (blocked on every provider), or `{ model, provider?, instance? }` to block it
 * on one provider kind or one account only. Null when it isn't valid.
 */
function normalizeBlockedEntry(raw) {
  if (typeof raw === "string") {
    const model = cleanId(raw, MODEL_ID_RE, 128);
    return model ? { model } : null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const model = cleanId(raw.model, MODEL_ID_RE, 128);
  if (!model) return null;
  const out = { model };
  for (const key of ["provider", "instance"]) {
    if (raw[key] === undefined || raw[key] === null) continue;
    const id = cleanId(raw[key], INSTANCE_ID_RE, 64);
    if (!id) return null;
    out[key] = id;
  }
  return out;
}

/** A `blocked` list (config/pick.json's or `settings.json`'s `pick.blocked`), its invalid entries left out. */
function normalizeBlocked(list) {
  return Array.isArray(list) ? list.map(normalizeBlockedEntry).filter(Boolean) : [];
}

/** Models the picker never chooses, from config/pick.json; `settings.json`'s `pick.blocked` replaces them when given. */
export const DEFAULT_PICK_BLOCKED = deepFreeze(normalizeBlocked(RAW_DEFAULT_CONFIG.blocked));

/**
 * `settings.json`'s `pick.accounts`: `{ <instance id>: { provider?, enabled? } }`, this machine's own. `provider` names
 * the provider kind (the T3 driver, e.g. `claudeAgent`) of an instance whose usage doesn't say; `enabled: false` keeps
 * the picker off that account. Invalid entries are left out.
 */
function normalizeAccounts(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw)) {
    const instance = cleanId(id, INSTANCE_ID_RE, 64);
    if (!instance || RESERVED_KEYS.has(instance) || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const provider = v.provider === undefined || v.provider === null ? null : cleanId(v.provider, INSTANCE_ID_RE, 64);
    if (v.provider !== undefined && v.provider !== null && !provider) continue;
    out[instance] = { ...(provider ? { provider } : {}), ...(v.enabled === false ? { enabled: false } : {}) };
  }
  return out;
}

/**
 * Effective pick configuration: `config/pick.json` merged with `settings.json`'s `pick.floors`,
 * `pick.tieWindowPercent`, `pick.difficulties` (or `pick.tiers`), `pick.roles`, `pick.blocked` (in place of the
 * default list) and `pick.accounts`. Invalid override entries fall back cleanly.
 */
export function resolvePickConfig(settings = readSettings()) {
  const raw = pickSettings(settings);
  const rawFloors = raw.floors && typeof raw.floors === "object" && !Array.isArray(raw.floors) ? raw.floors : {};
  const floors = {
    default: validPercent(rawFloors.default) ?? DEFAULT_PICK_FLOORS.default,
    long: validPercent(rawFloors.long) ?? DEFAULT_PICK_FLOORS.long,
    short: validPercent(rawFloors.short) ?? DEFAULT_PICK_FLOORS.short,
  };
  const tieWindowPercent = validPercent(raw.tieWindowPercent) ?? DEFAULT_TIE_WINDOW_PERCENT;

  const difficulties = { ...DEFAULT_PICK_DIFFICULTIES };
  const rawDiffs =
    raw.difficulties && typeof raw.difficulties === "object" && !Array.isArray(raw.difficulties)
      ? raw.difficulties
      : raw.tiers && typeof raw.tiers === "object" && !Array.isArray(raw.tiers)
        ? raw.tiers
        : {};
  for (const [tier, list] of Object.entries(rawDiffs)) {
    const key = String(tier).trim();
    if (!DIFFICULTY_KEY_RE.test(key) || !Array.isArray(list)) continue;
    const normalized = list.map(normalizeCandidate).filter(Boolean);
    if (normalized.length > 0) difficulties[key] = normalized;
  }

  const roles = { ...DEFAULT_PICK_ROLES };
  const rawRoles = raw.roles && typeof raw.roles === "object" && !Array.isArray(raw.roles) ? raw.roles : {};
  for (const [name, list] of Object.entries(rawRoles)) {
    const key = name.trim().toLowerCase();
    if (!key || RESERVED_KEYS.has(key) || !ROLE_NAME_RE.test(key) || redactStrict(key) !== key || !Array.isArray(list)) continue;
    const normalized = list.map(normalizeCandidate).filter(Boolean);
    if (normalized.length > 0) roles[key] = normalized;
  }

  // Like every other pick setting, `pick.blocked` replaces the default list when given (`[]` blocks nothing; a single
  // entry counts as a list of one).
  const rawBlocked = raw.blocked === undefined || raw.blocked === null ? null : Array.isArray(raw.blocked) ? raw.blocked : [raw.blocked];
  const blocked = rawBlocked ? normalizeBlocked(rawBlocked) : [...DEFAULT_PICK_BLOCKED];
  return { floors, tieWindowPercent, difficulties, roles, blocked, accounts: normalizeAccounts(raw.accounts) };
}

/** Parse `--difficulty <1-5>` (whole integer 1..5). */
function parseDifficulty(raw, flag = "--difficulty") {
  const s = String(raw ?? "").trim();
  if (!/^[1-5]$/.test(s)) {
    throw new Error(`Invalid ${flag} "${raw}" (expected a whole number ${DIFFICULTY_MIN}-${DIFFICULTY_MAX})`);
  }
  return Number(s);
}

/** Parse `--min-session <percent>` (0-100, optional trailing `%`). */
export function parseMinSession(raw, flag = "--min-session") {
  const s = String(raw ?? "").trim();
  const m = /^(\d+(?:\.\d+)?)\s*%?$/.exec(s);
  const n = m ? Number(m[1]) : NaN;
  if (!m || !Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error(`Invalid ${flag} "${raw}" (expected a percent 0-100)`);
  }
  return n;
}

/** Resolve the effective 5-hour session floor from flags and config (`--long`/`--short` are floor shortcuts only). */
function resolveFloor({ minSession, long = false, short = false, floors = DEFAULT_PICK_FLOORS } = {}) {
  if (long && short) throw new Error("use only one of --long or --short");
  if (minSession !== undefined && minSession !== null && minSession !== "") return parseMinSession(minSession);
  if (long) return floors.long;
  if (short) return floors.short;
  return floors.default;
}

/** Whether `--model` asks for usage-paced auto-selection (`--model auto`). */
export function isAutoModel(model) {
  return typeof model === "string" && model.trim().toLowerCase() === "auto";
}

/** Validate `pick` flags (`--difficulty <1-5>` or `--role <review|creative>`, plus `--min-session`, `--long`/`--short`). */
export function validatePickFlags({ difficulty, role, minSession, long = false, short = false, settings } = {}) {
  const config = resolvePickConfig(settings);
  const hasDiff = difficulty !== undefined && difficulty !== null && String(difficulty).trim() !== "";
  const hasRole = typeof role === "string" && role.trim() !== "";
  const roleNames = Object.keys(config.roles);
  if (hasDiff && hasRole) throw new Error(`pick takes either --difficulty <${DIFFICULTY_MIN}-${DIFFICULTY_MAX}> or --role <${roleNames.join("|")}>, not both`);
  if (!hasDiff && !hasRole) {
    throw new Error(`pick requires --difficulty <${DIFFICULTY_MIN}-${DIFFICULTY_MAX}> or --role <${roleNames.join("|")}>`);
  }
  let parsedDifficulty = null;
  let roleKey = null;
  if (hasDiff) {
    parsedDifficulty = parseDifficulty(difficulty);
  } else {
    roleKey = role.trim().toLowerCase();
    if (!Object.hasOwn(config.roles, roleKey)) {
      const hint = roleKey === "opus" || roleKey === "sonnet" ? ` (coding picks now use --difficulty 1-5)` : "";
      throw new Error(`Unknown role "${role}" (available: ${roleNames.join(", ")})${hint}`);
    }
  }
  const floor = resolveFloor({ minSession, long, short, floors: config.floors });
  return { difficulty: parsedDifficulty, role: roleKey, floor, config };
}

/** Validate `--difficulty` for `launch --model auto` (and `next --model auto`) before reading usage or settling. */
export function validateAutoLaunchOptions({ difficulty, role, minSession, long = false, short = false, settings } = {}) {
  const config = resolvePickConfig(settings);
  const floor = resolveFloor({ minSession, long, short, floors: config.floors });
  if (typeof role === "string" && role.trim() !== "") {
    throw new Error('launch --model auto uses --difficulty <1-5>, not --role (use "pick --role review" for reviews)');
  }
  if (difficulty === undefined || difficulty === null || String(difficulty).trim() === "") {
    throw new Error(`launch --model auto requires --difficulty <${DIFFICULTY_MIN}-${DIFFICULTY_MAX}>`);
  }
  const parsedDifficulty = parseDifficulty(difficulty);
  return { difficulty: parsedDifficulty, floor, config };
}
