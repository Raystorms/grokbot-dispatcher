/**
 * Old build and log output in a checkout, removed by the rules the repository itself lists (`outputs` in its
 * `.grokbot-dispatcher/verify.json`, lib/repo/verify-policy.js): nothing is removed in a repository that lists none.
 * Only what git ignores and doesn't track, inside the checkout, and never the newest entry of a rule. After a queued
 * job it runs by itself in a linked worktree; in a main checkout only when asked (`compute clean`).
 */
import { lstatSync, rmSync } from "node:fs";
import path from "node:path";
import { listDir, realpathOr } from "../fs-paths.js";
import { globRegExp } from "../glob.js";
import { round1 } from "../usage/numbers.js";

const GB = 1024 ** 3;

const lstatOr = (p) => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};

/**
 * Bytes under `p` and when anything in it last changed, links not followed: a build that overwrites files deep in its
 * folder leaves the folder's own time as it was.
 */
function measure(p) {
  const st = lstatOr(p);
  if (!st) return { bytes: 0, changedMs: 0 };
  const all = { bytes: st.isDirectory() ? 0 : st.size, changedMs: st.mtimeMs };
  if (!st.isDirectory()) return all;
  for (const name of listDir(p)) {
    const inside = measure(path.join(p, name));
    all.bytes += inside.bytes;
    all.changedMs = Math.max(all.changedMs, inside.changedMs);
  }
  return all;
}

/**
 * The entries a rule's path matches in `root`, newest first. Each folder on the way is a real one (never a link out of
 * the checkout); `*` and `?` match within a name.
 */
function entriesOf(root, rulePath) {
  let found = [root];
  for (const part of rulePath.split("/")) {
    const matches = globRegExp(part);
    found = found.flatMap((dir) => (lstatOr(dir)?.isDirectory() ? listDir(dir).filter((name) => name !== ".git" && matches.test(name)).map((name) => path.join(dir, name)) : []));
  }
  return found.map((p) => ({ path: p, ...measure(p) })).sort((a, b) => b.changedMs - a.changedMs);
}

/** What a rule removes of its entries (newest first): those past `keep`, then the oldest while they take over `maxGb`. */
function surplus(entries, { keep, maxGb }) {
  const kept = keep === undefined ? entries : entries.slice(0, keep);
  const out = entries.slice(kept.length);
  if (maxGb !== undefined) {
    let total = 0;
    for (const [i, e] of kept.entries()) {
      total += e.bytes;
      if (i > 0 && total > maxGb * GB) out.push(e);
    }
  }
  return out;
}

/**
 * Remove (or with `dryRun` only name) the surplus of each rule in the checkout at `root`.
 * @param {{ root: string, rules: { path: string, keep?: number, maxGb?: number }[], dryRun?: boolean }} what
 * @param {{ disposable: (relPaths: string[]) => Promise<Set<string>> }} git which of the paths git ignores and tracks
 *   nothing in (lib/repo/verify.js)
 * @returns {Promise<{ removed: { path: string, gb: number }[], kept: { path: string, why: string }[] }>}
 */
export async function cleanOutputs({ root, rules, dryRun = false }, { disposable }) {
  const top = realpathOr(root);
  const found = new Map(rules.flatMap((rule) => surplus(entriesOf(top, rule.path), rule)).map((e) => [path.relative(top, e.path).split(path.sep).join("/"), e]));
  const removed = [];
  const kept = [];
  if (!found.size) return { removed, kept };
  const allowed = await disposable([...found.keys()]);
  for (const [rel, { path: full, bytes }] of found) {
    if (!allowed.has(rel)) {
      kept.push({ path: rel, why: "git tracks it, or doesn't ignore it" });
      continue;
    }
    try {
      if (!dryRun) rmSync(full, { recursive: true, force: true });
      removed.push({ path: rel, gb: round1(bytes / GB) });
    } catch (e) {
      kept.push({ path: rel, why: `could not be removed (${e?.code ?? "error"})` });
    }
  }
  return { removed, kept };
}
