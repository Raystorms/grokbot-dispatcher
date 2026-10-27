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

/** Findings `{ rule, column, length }` for one line of text. `where.file` is a repo path, or null for a commit message. */
export function scanLine(text, where = { file: null }) {
  const found = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (const m of text.matchAll(rule.re)) {
      if (rule.allow?.(m, where)) continue;
      const listed = (a) => a.rule === rule.id && a.text === m[0] && (a.file === where.file || where.file === RULES_FILE);
      if (ALLOWLIST.some(listed)) continue;
      found.push({ rule: rule.id, column: m.index + 1, length: m[0].length });
    }
  }
  return found;
}

/** Findings `{ file, line, rule, column }` for every line of `text`. */
export function scanText(text, file = null, firstLine = 1) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    for (const f of scanLine(line, { file })) out.push({ file, line: firstLine + i, ...f });
  });
  return out;
}

/**
 * The file name of a "diff --git a/<path> b/<path>" line of a `--no-renames` diff (both halves are the
 * same), unquoted if git quoted it. git writes this line also for empty and binary files.
 */
function diffGitName(raw) {
  const rest = raw.slice("diff --git ".length);
  return rest.slice(0, (rest.length - 1) / 2).replace(/^"(.*)"$/, "$1").replace(/^a\//, "");
}

/** The added lines of a `--no-renames` unified diff with a/ b/ prefixes as `{ file, line, text }`, with new-file line numbers. */
export function addedLines(diff) {
  const out = [];
  let file = null;
  let inHeader = false;
  let line = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      inHeader = true;
      file = diffGitName(raw);
      continue;
    }
    if (inHeader && !raw.startsWith("@@ ")) continue;
    inHeader = false;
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

/** The file names of a diff (see addedLines). */
export function diffFiles(diff) {
  return diff.split("\n").filter((raw) => raw.startsWith("diff --git ")).map(diffGitName);
}

/** The file name with every personal-looking match replaced by ***. */
export function maskPath(file) {
  let masked = file;
  for (const g of scanLine(file, { file }).sort((a, b) => b.column - a.column)) {
    masked = masked.slice(0, g.column - 1) + "***" + masked.slice(g.column - 1 + g.length);
  }
  return masked;
}

/** Findings `{ file, path: true, rule }` for a file name. */
export function scanPath(file) {
  return scanLine(file, { file }).map((f) => ({ file, path: true, rule: f.rule }));
}

/** Findings for the added lines and the file names of a unified diff. */
export function scanDiff(diff) {
  const out = [];
  for (const file of diffFiles(diff)) out.push(...scanPath(file));
  for (const a of addedLines(diff)) {
    for (const f of scanLine(a.text, { file: a.file })) out.push({ file: a.file, line: a.line, ...f });
  }
  return out;
}

/** Findings for a commit message; `commit` labels them. */
export function scanMessage(message, commit) {
  return scanText(message, null).map((f) => ({ ...f, commit }));
}

export function formatFinding(f) {
  if (f.path) return `file name ${maskPath(f.file)}: looks like personal info (${f.rule})`;
  const where = f.commit ? `commit ${f.commit.slice(0, 10)} message line ${f.line}` : `${maskPath(f.file)}:${f.line}:${f.column}`;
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

/**
 * Findings for base...head (added lines, file names) and base..head (commit messages). Without a usable
 * base (a new branch, or a force push whose old tip isn't fetched) the whole of head and all its history's
 * messages are scanned.
 */
export function scanRange(base, head) {
  const from = base && !/^0+$/.test(base) && revExists(base) ? base : null;
  const diffArgs = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "-U0", "--diff-filter=AMT"];
  const diff = git([...diffArgs, from ? `${from}...${head}` : EMPTY_TREE, ...(from ? [] : [head])]);
  const log = git(["log", "--format=%H%x00%B%x1e", from ? `${from}..${head}` : head]);
  const out = scanDiff(diff);
  for (const entry of log.split("\x1e")) {
    const [sha, message] = entry.replace(/^\n/, "").split("\x00");
    if (sha && message !== undefined) out.push(...scanMessage(message, sha));
  }
  return out;
}

/** Findings for every tracked file name and every line of every tracked text file of the checkout at `cwd`. */
export function scanTree(cwd = process.cwd()) {
  const out = [];
  for (const file of git(["-c", "core.quotePath=false", "ls-files", "-z"], cwd).split("\0").filter(Boolean)) {
    let buf;
    try {
      buf = readFileSync(path.join(cwd, file));
    } catch {
      continue;
    }
    out.push(...scanPath(file));
    if (buf.includes(0)) continue;
    out.push(...scanText(buf.toString("utf8"), file));
  }
  return out;
}

/** A workflow command property value, escaped as GitHub requires. */
function escapeProperty(value) {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  let findings;
  if (argv.includes("--all")) findings = scanTree(git(["rev-parse", "--show-toplevel"]).trim());
  else if (arg("--head")) findings = scanRange(arg("--base"), arg("--head"));
  else {
    console.error("usage: privacy-scan.mjs --base <rev> --head <rev> | --all");
    return 2;
  }
  const annotate = process.env.GITHUB_ACTIONS === "true";
  for (const f of findings) {
    // A file whose name itself looks personal gets no file= property, so the log only shows it masked.
    const at = f.file && !f.path && maskPath(f.file) === f.file ? `file=${escapeProperty(f.file)},line=${f.line},col=${f.column}` : "";
    console.log(annotate ? `::error ${at}::${formatFinding(f)}` : formatFinding(f));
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
