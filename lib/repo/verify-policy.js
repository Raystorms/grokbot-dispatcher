/**
 * A repository's own verification policy, `.grokbot-dispatcher/verify.json` in its root: which checks a change gets
 * while it is worked on, what the full suite is, and where that one runs. The repository decides all of it; one
 * without the file has no policy, and nothing here makes one up. Parsing and choosing are pure.
 */
import path from "node:path";
import { codedError } from "../coded-error.js";
import { kindFields } from "../compute/kinds.js";
import { globRegExp } from "../glob.js";
import { readText } from "../json-store.js";

export const POLICY_PATH = ".grokbot-dispatcher/verify.json";

/** Where the full suite runs: once on each change's final code, only where a branch lands, or only when asked for. */
const FULL_WHEN = ["final", "landing", "manual"];

const CHECK_NAME_RE = /^[A-Za-z0-9][\w.-]{0,59}$/;

const isMap = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isWords = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x);

/** `{files}` as an argument of its own: the changed files the check is for. */
export const FILES_ARG = "{files}";

function parseCheck(name, raw, bad) {
  if (!CHECK_NAME_RE.test(name)) return bad(`checks has the name "${name}"; use letters, digits, ".", "_" and "-"`);
  if (!isMap(raw)) return bad(`checks.${name} is not an object`);
  if (!isWords(raw.run) || !raw.run.length) return bad(`checks.${name}.run is not a list of words, like ["npm", "test"]`);
  if (raw.run.some((w) => w !== FILES_ARG && w.includes(FILES_ARG))) return bad(`checks.${name}.run uses ${FILES_ARG} inside a word; it has to be a word of its own`);
  if (raw.kind !== undefined && typeof raw.kind !== "string") return bad(`checks.${name}.kind is not a name`);
  if (raw.timeoutMinutes !== undefined && !(raw.timeoutMinutes > 0)) return bad(`checks.${name}.timeoutMinutes is not a number above 0`);
  if (raw.cwd !== undefined && !insideRoot(raw.cwd)) return bad(`checks.${name}.cwd is not a folder inside the repository, like "web"`);
  if (raw.output !== undefined && typeof raw.output !== "string") return bad(`checks.${name}.output is not a path`);
  if (raw.rewrites !== undefined && !isWords(raw.rewrites)) return bad(`checks.${name}.rewrites is not a list of path patterns`);
  return { name, run: raw.run, kind: raw.kind, needs: kindFields(raw), cwd: raw.cwd, output: raw.output, rewrites: raw.rewrites ?? [], timeoutMinutes: raw.timeoutMinutes };
}

/** A path the repository may name, for cleaning or to run in: below its root, written with `/`. */
const insideRoot = (p) => typeof p === "string" && p !== "" && !p.includes("\\") && !/^(?:\/|[A-Za-z]:)/.test(p) && p.split("/").every((part) => part && part !== "." && part !== ".." && part !== "**" && part !== ".git");

function parseOutputs(raw, bad) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return bad("outputs is not a list");
  return raw.map((o, i) => {
    if (!isMap(o) || !insideRoot(o.path)) return bad(`outputs[${i}].path is not a path inside the repository, like "Builds/*"`);
    if (o.keep === undefined && o.maxGb === undefined) return bad(`outputs[${i}] needs keep (how many to keep) or maxGb`);
    if (o.keep !== undefined && !(Number.isInteger(o.keep) && o.keep >= 1)) return bad(`outputs[${i}].keep is not a whole number of 1 or more`);
    if (o.maxGb !== undefined && !(o.maxGb > 0)) return bad(`outputs[${i}].maxGb is not a number above 0`);
    return { path: o.path, keep: o.keep, maxGb: o.maxGb };
  });
}

function parseFull(raw, known, bad) {
  if (raw === undefined) return null;
  if (!isMap(raw)) return bad("full is not an object");
  if (!FULL_WHEN.includes(raw.when)) return bad(`full.when is one of ${FULL_WHEN.join(", ")}`);
  for (const field of ["branches", "into"]) if (raw[field] !== undefined && !isWords(raw[field])) return bad(`full.${field} is not a list of branch names`);
  const branches = raw.branches ?? [];
  const into = raw.into ?? [];
  if (raw.when === "landing" && !branches.length && !into.length) return bad('full.when "landing" needs full.branches (the branches it runs on) or full.into (the branches it runs before a merge into)');
  return { checks: known(raw.checks, "full.checks"), when: raw.when, branches, into };
}

/** The policy in `text` (`from`: where it was read, for the error). Throws `verify-policy-invalid` naming the field. */
export function parsePolicy(text, from = POLICY_PATH) {
  const bad = (why) => {
    throw codedError(`${from}: ${why}`, "verify-policy-invalid", { hint: 'The format is under "verify" in docs/reference.md.' });
  };
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return bad(`not valid JSON (${e.message})`);
  }
  if (!isMap(raw) || !isMap(raw.checks ?? {})) return bad("not an object with checks");
  if (raw.base !== undefined && (typeof raw.base !== "string" || !raw.base)) return bad("base is not a branch name");
  const checks = new Map(Object.entries(raw.checks ?? {}).map(([name, c]) => [name, parseCheck(name, c, bad)]));
  const known = (names, field) => {
    if (!isWords(names)) return bad(`${field} is not a list of check names`);
    const unknown = names.find((n) => !checks.has(n));
    return unknown ? bad(`${field} names "${unknown}", which is not in checks`) : names;
  };
  if (raw.targeted !== undefined && !Array.isArray(raw.targeted)) return bad("targeted is not a list");
  const targeted = (raw.targeted ?? []).map((rule, i) => {
    if (!isMap(rule) || !isWords(rule.paths) || !rule.paths.length) return bad(`targeted[${i}].paths is not a list of path patterns`);
    return { paths: rule.paths, checks: known(rule.checks, `targeted[${i}].checks`) };
  });
  const full = parseFull(raw.full, known, bad);
  const needsFiles = full?.checks.find((n) => checks.get(n).run.includes(FILES_ARG));
  if (needsFiles) return bad(`full.checks names "${needsFiles}", which checks only ${FILES_ARG}`);
  return { base: raw.base ?? null, checks, targeted, otherwise: known(raw.otherwise ?? [], "otherwise"), full, outputs: parseOutputs(raw.outputs, bad) };
}

/** The policy in the checkout at `root`, or null when it has none. */
export function readPolicy(root) {
  const text = readText(path.join(root, POLICY_PATH));
  return text === null ? null : parsePolicy(text);
}

/** Whether a policy says anything about checks: one with only `outputs` leaves them to the repository's instructions and `npm test`. */
export const asksForChecks = (policy) => Boolean(policy && (policy.full || policy.targeted.length || policy.otherwise.length));

/** Whether work in the checkout at `root` is verified with `verify` (also with a broken policy: `verify` says what is wrong with it). */
export function usesVerify(root) {
  try {
    return asksForChecks(readPolicy(root));
  } catch {
    return true;
  }
}

/**
 * The checks a change gets: for each changed file, those of every rule that matches it, else `otherwise`. Each check
 * once, in the order `checks` lists them, with the files it was chosen for.
 * @returns {{ check: object, files: string[] }[]}
 */
export function targetedChecks(policy, changedFiles) {
  const rules = policy.targeted.map((r) => ({ matches: r.paths.map(globRegExp), checks: r.checks }));
  const filesOf = new Map();
  for (const file of changedFiles) {
    const hits = rules.filter((r) => r.matches.some((re) => re.test(file)));
    for (const name of new Set(hits.length ? hits.flatMap((r) => r.checks) : policy.otherwise)) filesOf.set(name, [...(filesOf.get(name) ?? []), file]);
  }
  return [...policy.checks.values()].filter((c) => filesOf.has(c.name)).map((check) => ({ check, files: filesOf.get(check.name) }));
}

/**
 * Whether the full suite runs here, for work on `branch` going into `into` (null: not known).
 * @returns {{ runs: boolean, why?: string }}
 */
export function fullRunsHere(policy, { branch, into }) {
  const { full } = policy;
  if (!full) return { runs: false, why: "this repository's policy names no full suite" };
  if (full.when === "final") return { runs: true };
  if (full.when === "manual") return { runs: false, why: "this repository runs its full suite only when asked to (--force)" };
  const named = (patterns, name) => Boolean(name) && patterns.some((p) => globRegExp(p).test(name));
  if (named(full.branches, branch) || named(full.into, into)) return { runs: true };
  const where = [...(full.branches.length ? [`on ${full.branches.join(", ")}`] : []), ...(full.into.length ? [`before a merge into ${full.into.join(", ")}`] : [])];
  return { runs: false, why: `this repository runs its full suite at landing (${where.join(", or ")}), not on ${branch ?? "a detached commit"}` };
}
