#!/usr/bin/env node
/**
 * Public personal-info check: scans added lines of a diff, and commit messages, for the generic patterns
 * in scripts/privacy-rules.mjs. Findings name the file (or commit) and line and the rule, never the
 * matched text.
 *
 *   node scripts/privacy-scan.mjs --base <rev> --head <rev>   added lines of base...head and the messages of base..head
 *   node scripts/privacy-scan.mjs --all                       every line of every tracked file
 *
 * Exit code 1 when anything is found.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOWLIST, RULES, RULES_FILE } from "./privacy-rules.mjs";

/** Findings `{ rule, line, column }` for one line of text. `where.file` is a repo path, or null for a commit message. */
export function scanLine(text, where = { file: null }) {
  const found = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (const m of text.matchAll(rule.re)) {
      if (rule.allow?.(m, where)) continue;
      if (ALLOWLIST.some((a) => a.rule === rule.id && a.file === where.file && a.text === m[0])) continue;
      found.push({ rule: rule.id, column: m.index + 1 });
    }
  }
  return found;
}

/** Findings `{ file, line, rule, column }` for every line of `text`. */
export function scanText(text, file = null, firstLine = 1) {
  if (file === RULES_FILE) return [];
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    for (const f of scanLine(line, { file })) out.push({ file, line: firstLine + i, ...f });
  });
  return out;
}

/**
 * The added lines of a unified diff (`git diff -U0 --no-prefix` or with a/ b/ prefixes) as
 * `{ file, line, text }`, with new-file line numbers.
 */
export function addedLines(diff) {
  const out = [];
  let file = null;
  let inHeader = false;
  let line = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      inHeader = true;
      file = null;
      continue;
    }
    if (inHeader) {
      if (raw.startsWith("+++ ")) {
        const name = raw.slice(4).replace(/\t$/, "");
        file = name === "/dev/null" ? null : name.replace(/^b\//, "");
        continue;
      } else if (raw.startsWith("@@ ")) {
        inHeader = false;
      } else continue;
    }
    if (raw.startsWith("@@ ")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
      line = m ? Number(m[1]) : 0;
    } else if (file && raw.startsWith("+")) {
      out.push({ file, line, text: raw.slice(1).replace(/\r$/, "") });
      line++;
    } else if (raw.startsWith(" ")) {
      line++;
    }
  }
  return out;
}

/** Findings for the added lines of a unified diff. */
export function scanDiff(diff) {
  const out = [];
  for (const a of addedLines(diff)) {
    if (a.file === RULES_FILE) continue;
    for (const f of scanLine(a.text, { file: a.file })) out.push({ file: a.file, line: a.line, ...f });
  }
  return out;
}

/** Findings for a commit message; `commit` labels them. */
export function scanMessage(message, commit) {
  return scanText(message, null).map((f) => ({ ...f, commit }));
}

export function formatFinding(f) {
  const where = f.commit ? `commit ${f.commit.slice(0, 10)} message line ${f.line}` : `${f.file}:${f.line}:${f.column}`;
  return `${where}: looks like personal info (${f.rule})`;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function revExists(rev) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Findings for base...head (added lines) and base..head (commit messages). A missing base scans head's own commit only. */
export function scanRange(base, head) {
  const usable = base && !/^0+$/.test(base) && revExists(base);
  const parent = revExists(`${head}^`) ? `${head}^` : null;
  const from = usable ? base : parent;
  const diffArgs = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "-U0", "--diff-filter=AM"];
  const diff = git([...diffArgs, from ? `${from}...${head}` : EMPTY_TREE, ...(from ? [] : [head])]);
  const range = usable ? `${base}..${head}` : null;
  const log = git(["log", "--format=%H%x00%B%x1e", ...(range ? [range] : ["-1", head])]);
  const out = scanDiff(diff);
  for (const entry of log.split("\x1e")) {
    const [sha, message] = entry.replace(/^\n/, "").split("\x00");
    if (sha && message !== undefined) out.push(...scanMessage(message, sha));
  }
  return out;
}

/** Findings for every line of every tracked text file of the checkout at `cwd`. */
export function scanTree(cwd = process.cwd()) {
  const out = [];
  for (const file of git(["-c", "core.quotePath=false", "ls-files", "-z"], cwd).split("\0").filter(Boolean)) {
    let buf;
    try {
      buf = readFileSync(path.join(cwd, file));
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    out.push(...scanText(buf.toString("utf8"), file));
  }
  return out;
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  let findings;
  if (argv.includes("--all")) findings = scanTree();
  else if (arg("--head")) findings = scanRange(arg("--base"), arg("--head"));
  else {
    console.error("usage: privacy-scan.mjs --base <rev> --head <rev> | --all");
    return 2;
  }
  const annotate = process.env.GITHUB_ACTIONS === "true";
  for (const f of findings) {
    console.log(annotate && f.file ? `::error file=${f.file},line=${f.line},col=${f.column}::${formatFinding(f)}` : formatFinding(f));
  }
  if (findings.length) {
    console.log(
      `\n${findings.length} finding(s). Use neutral examples (C:\\Users\\me, /Users/me, @example.com) and the ids in test/fixtures.js;` +
        ` a harmless match can go in the allowlist in scripts/privacy-rules.mjs.`,
    );
    return 1;
  }
  console.log("No personal info found.");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
