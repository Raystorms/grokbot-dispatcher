import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { realpathOr } from "../../fs-paths.js";
import { readJsonSafe } from "../../json-store.js";
import { codedError } from "../../coded-error.js";
import { redactSecrets } from "../../redact.js";
import { codexConfigNotes, codexTrust, trustCodexHooks } from "./codex-trust.js";
import { findHomes, homeAt, hooksFile } from "./homes.js";
import { hooksFor, runIn } from "./hooks.js";
import { installState, withHooks } from "./merge.js";
import { changeSettingsFile, readSettingsFile } from "./settings-file.js";

/** `harness install`, `update`, `uninstall` and the homes part of `status`: the harness's hooks in each CLI's settings on this device. */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = path.join(ROOT, "bin", "harness-hook.mjs");

/** Folders on PATH that are there for one shell only: fnm makes one for each. */
const PER_SHELL_RE = /[\\/](?:fnm_multishells|run[\\/]user)[\\/]/;

/**
 * The node the hooks run: the PATH entry that leads to this one, as that stays when a version manager or Homebrew moves
 * to a new version, else this one itself.
 */
export function stableNode({ env = process.env, execPath = process.execPath } = {}) {
  const name = path.basename(execPath);
  const real = realpathOr(execPath);
  const onPath = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir) && !PER_SHELL_RE.test(`${dir}/`)).map((dir) => path.join(dir, name));
  return onPath.find((p) => existsSync(p) && realpathOr(p) === real) ?? execPath;
}

/** This install is a linked worktree: a folder that comes and goes, and the hooks would point into it. */
function isWorktree(root = ROOT) {
  try {
    return statSync(path.join(root, ".git")).isFile();
  } catch {
    return false;
  }
}

const where = (deps) => ({ node: deps.node ?? stableNode(deps), script: deps.script ?? SCRIPT });

/** The homes a command acts on, and the ones it leaves out. */
function chosen(home, deps) {
  const found = findHomes(deps);
  return home ? { homes: [homeAt(home, found)], skipped: [] } : found;
}

/** Whether Codex will run the hooks, asked of Codex itself; `"unknown"` with why when it can't be asked. */
async function trustOf(home, trust, deps) {
  try {
    return { trust: await (trust ? (deps.trustCodexHooks ?? trustCodexHooks) : (deps.codexTrust ?? codexTrust))(home) };
  } catch (e) {
    return { trust: "unknown", trustError: redactSecrets(e.message) };
  }
}

const TRUST_NOTES = {
  "needs-trust": "Codex runs these only once they are trusted: open `codex` with this home and press t in `/hooks`, or run `harness install --trust`",
  "switched-off": "someone switched one of these off in Codex's `/hooks`",
  "not-listed": "Codex does not list these hooks; is its version 0.180 or later?",
};

/** What the user should know about a home after a change, or at `status`. */
function notesOn({ cli, home }, { settings, trust }) {
  if (cli === "codex") return [...codexConfigNotes(home), ...(TRUST_NOTES[trust] ? [TRUST_NOTES[trust]] : [])];
  return settings.disableAllHooks === true ? ["`disableAllHooks` is on in this settings.json, so no hook runs"] : [];
}

/** Changes one home's settings; its result, never a throw: one that can't be changed doesn't stop the others. */
async function changeHome(target, { remove, trust, dryRun }, deps) {
  const file = hooksFile(target);
  const wanted = remove ? [] : hooksFor(target.cli, where(deps));
  const base = { ...target, file };
  try {
    const before = readSettingsFile(file).settings;
    let plan;
    const apply = (settings) => ((plan = withHooks(settings, wanted)), plan.changed && !dryRun ? plan.settings : null);
    const copy = changeSettingsFile(file, apply);
    const had = installState(before, []) !== "installed";
    const action = !plan.changed ? "unchanged" : remove ? "removed" : had ? "updated" : "installed";
    const asked = target.cli === "codex" && !remove && !dryRun ? await trustOf(target.home, trust, deps) : {};
    const notes = notesOn(target, { settings: before, ...asked });
    if (target.cli === "codex" && plan.moved.length) notes.push(`your own ${plan.moved.join(", ")} hooks moved up a place, so Codex may ask you to review them again`);
    return { ...base, action, ...asked, ...(copy ? { backup: copy } : {}), ...(notes.length ? { notes } : {}) };
  } catch (e) {
    return { ...base, action: "failed", error: redactSecrets(e.message), ...(e.hint ? { hint: e.hint } : {}) };
  }
}

/**
 * Adds the hooks (or brings them up to date, or with `remove` takes them out) in every home, or the one `home` names.
 * @param {{ home?: string, remove?: boolean, present?: boolean, trust?: boolean, dryRun?: boolean, force?: boolean }} opts
 *   `present`: only the homes that have them already
 */
export async function changeHooks({ home, remove = false, present = false, trust = false, dryRun = false, force = false }, deps = {}) {
  if (!remove && !force && !dryRun && (deps.isWorktree ?? isWorktree)()) {
    throw codedError(`This is a linked worktree (${ROOT}), and the hooks would stop working once it is gone or on another branch`, "harness-from-worktree", { hint: "Run it from the main checkout of grokbot-dispatcher, or add --force to try this copy." });
  }
  const found = chosen(home, deps);
  // An account switched off since has them still: they are taken out, or brought up to date, there too.
  const off = remove || present ? found.skipped.filter((h) => hasHooks(h, remove)) : [];
  const skipped = found.skipped.filter((h) => !off.includes(h));
  const results = [];
  for (const target of [...found.homes.filter((h) => !present || hasHooks(h)), ...off]) results.push(await changeHome(target, { remove, trust, dryRun }, deps));
  return { ok: results.every((r) => r.action !== "failed"), ...(dryRun ? { dryRun: true } : {}), homes: results, ...(skipped.length ? { skipped } : {}) };
}

/** Whether the home has hooks of ours. `unread`: the answer for a file that can't be read, as changeHome says what is wrong with it. */
function hasHooks(target, unread = true) {
  try {
    return runIn(readSettingsFile(hooksFile(target)).settings) !== null;
  } catch {
    return unread;
  }
}

/** Each home with whether the hooks are in it as this version writes them, and whether they can run. */
export async function hooksStatus({ home } = {}, deps = {}) {
  const { homes, skipped } = chosen(home, deps);
  const results = await Promise.all(
    homes.map(async (target) => {
      const file = hooksFile(target);
      try {
        const { settings } = readSettingsFile(file);
        const state = installState(settings, hooksFor(target.cli, where(deps)));
        const asked = target.cli === "codex" && state !== "absent" ? await trustOf(target.home, false, deps) : {};
        const { node, script } = runIn(settings) ?? {};
        const notes = state === "absent" ? [] : notesOn(target, { settings, ...asked });
        if (script && !existsSync(script)) notes.push("the file the hooks run is gone, so they do nothing: run `harness install` again");
        if (node && path.isAbsolute(node) && !existsSync(node)) notes.push(`the node the hooks run is gone (${node}), so they do nothing: run \`harness install\` again`);
        return { ...target, file, state, ...(script ? { script } : {}), ...asked, ...(notes.length ? { notes } : {}) };
      } catch (e) {
        return { ...target, file, state: "unreadable", error: redactSecrets(e.message) };
      }
    }),
  );
  return { homes: results, ...(skipped.length ? { skipped } : {}), version: readJsonSafe(path.join(ROOT, "package.json"))?.version ?? null };
}
