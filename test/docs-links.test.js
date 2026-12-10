import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandHelp } from "../lib/cli/help.js";
import { COMMANDS } from "../lib/cli/commands/index.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["node_modules", ".git"]);

function walk(dir, keep, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, keep, out);
    else if (keep(name)) out.push(full);
  }
  return out;
}

// LF text: a Windows checkout (core.autocrlf) has CRLF, and the caps and regexes measure what the repo holds.
const read = (file) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const rel = (file) => path.relative(ROOT, file).replaceAll("\\", "/");
const MARKDOWN = walk(ROOT, (n) => n.endsWith(".md"));

/** The text with fenced code blocks and inline code spans taken out (what is left is prose and links). */
function prose(text) {
  return text.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "").replace(/`[^`\n]*`/g, "``");
}

/** GitHub's heading anchors for a markdown file (duplicates get -1, -2, …), plus its explicit `<a id>` anchors. */
function anchorsOf(text) {
  const anchors = new Set();
  const seen = new Map();
  const body = text.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "");
  for (const m of body.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const slug = m[1]
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    anchors.add(n === 0 ? slug : `${slug}-${n}`);
  }
  for (const m of text.matchAll(/<a\s+[^>]*\bid="([^"]+)"/g)) anchors.add(m[1]);
  return anchors;
}

describe("docs links", () => {
  it("every relative link, image and anchor in every markdown file resolves", () => {
    const anchorCache = new Map();
    const anchors = (file) => {
      if (!anchorCache.has(file)) anchorCache.set(file, anchorsOf(read(file)));
      return anchorCache.get(file);
    };
    const broken = [];
    for (const file of MARKDOWN) {
      const text = read(file);
      const targets = [];
      for (const m of prose(text).matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) targets.push(m[1]);
      for (const m of text.matchAll(/\b(?:src|srcset|href)="([^"]+)"/g)) targets.push(m[1]);
      for (const target of targets) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        const [filePart, fragment] = target.split("#");
        const resolved = filePart ? path.resolve(path.dirname(file), filePart) : file;
        if (!existsSync(resolved)) {
          broken.push(`${rel(file)}: ${target} (no such file)`);
          continue;
        }
        if (fragment && resolved.endsWith(".md") && !anchors(resolved).has(fragment)) {
          broken.push(`${rel(file)}: ${target} (no such heading)`);
        }
      }
    }
    assert.deepEqual(broken, []);
  });

  it("finds the anchors the way GitHub does", () => {
    const found = anchorsOf("# One `two` <three>\n\n## One `two` <three>\n\n```\n# not a heading\n```\n\n<a id=\"named\"></a>text\n");
    assert.deepEqual([...found].sort(), ["named", "one-two-three", "one-two-three-1"]);
  });

  it("has no leftover BOT_SETUP.md, and no doc points at it", () => {
    assert.equal(existsSync(path.join(ROOT, "BOT_SETUP.md")), false);
    const pointing = MARKDOWN.filter((file) => read(file).includes("BOT_SETUP")).map(rel);
    assert.deepEqual(pointing, []);
  });

  it("lists the docs the README and AGENTS.md point readers to", () => {
    const readme = read(path.join(ROOT, "README.md"));
    for (const doc of ["install", "bot-setup", "features", "backends", "reference", "contributing"]) {
      assert.ok(readme.includes(`docs/${doc}.md`), `README.md links docs/${doc}.md`);
      assert.ok(existsSync(path.join(ROOT, "docs", `${doc}.md`)), `docs/${doc}.md exists`);
    }
    assert.ok(readme.includes("skills/grokbot-dispatcher/SKILL.md"));
  });
});

/** `help` blocks per command name: `{ name -> text of every help entry that starts with it }`. */
function helpByCommand() {
  const byName = new Map();
  let names = [];
  for (const line of commandHelp().split("\n")) {
    const entry = /^ {2}([a-z][a-z-]*(?: \| [a-z-]+)*)/.exec(line);
    if (entry) {
      names = entry[1].split(" | ");
      for (const name of names) byName.set(name, (byName.get(name) ?? "") + "\n" + line);
    } else if (/^ {5,}\S/.test(line)) {
      for (const name of names) byName.set(name, byName.get(name) + "\n" + line);
    } else {
      names = [];
    }
  }
  return byName;
}

/** Flags the help describes once for every command (`--bot-name`, with `--bot`, on any command). */
const GLOBAL_FLAGS = ["--bot-name"];

const SKILL_NAMES = ["grokbot-dispatcher", "grokbot-dispatcher-wake"];

/** Commands the CLI has that a skill's backticked `command --flag` spans use, checked against the help text. */
function wrongCommandUses(skill, help) {
  const wrong = [];
  for (const m of skill.matchAll(/`([^`\n]+)`/g)) {
    const span = m[1].replace(/^grokbot-dispatcher\s+/, "");
    const [first] = span.split(/\s+/);
    if (!(first in COMMANDS) || !/\s--/.test(span)) continue;
    const block = help.get(first);
    if (!block) {
      wrong.push(`${first}: not in the help text`);
      continue;
    }
    for (const flag of span.match(/--[a-z][a-z-]*/g)) {
      if (!GLOBAL_FLAGS.includes(flag) && !block.includes(flag)) wrong.push(`${first} ${flag}`);
    }
  }
  return wrong;
}

describe("the bot skills and the CLI", () => {
  const skills = Object.fromEntries(SKILL_NAMES.map((name) => [name, read(path.join(ROOT, "skills", name, "SKILL.md"))]));
  const skill = skills["grokbot-dispatcher"];
  const wake = skills["grokbot-dispatcher-wake"];
  const help = helpByCommand();

  it("have the frontmatter a bot saves them with", () => {
    for (const name of SKILL_NAMES) {
      const front = new RegExp("^---\\nname: " + name + "\\ndescription: >-\\n([\\s\\S]*?)\\n---\\n").exec(skills[name]);
      assert.ok(front, `${name}: name and description frontmatter`);
      assert.ok(front[1].trim().length > 40, `${name}: a description`);
    }
  });

  it("only use commands and flags the CLI has", () => {
    for (const name of SKILL_NAMES) assert.deepEqual(wrongCommandUses(skills[name], help), [], name);
  });

  it("name every command their sections are about", () => {
    for (const command of ["launch", "send", "read", "answer", "approve", "takeover", "handback", "settle", "unsettle", "auto-resume", "compact", "gate", "merge", "sync", "sessions", "store", "notify", "setup"]) {
      assert.ok(command in COMMANDS, `${command} is a CLI command`);
      assert.ok(new RegExp("`(?:grokbot-dispatcher )?" + command + "\\b").test(skill), `the skill covers ${command}`);
    }
    for (const command of ["answer", "approve", "send", "settle", "next", "takeover", "handback", "auth"]) {
      assert.ok(command in COMMANDS, `${command} is a CLI command`);
      assert.ok(new RegExp("`(?:grokbot-dispatcher )?" + command + "\\b").test(wake), `the wake skill covers ${command}`);
    }
  });

  it("are generic: no home paths, machine or personal names", () => {
    for (const name of SKILL_NAMES) {
      assert.doesNotMatch(skills[name], /[A-Za-z]:\\(?!Users\\me\b)[A-Za-z]|\/Users\/(?!me\b)|\/home\/(?!me\b)/, name);
      assert.doesNotMatch(skills[name], /Closure|Pi\b|Unity|Opus|Sonnet|Haiku|codex-review/, name);
    }
  });

  it("keep the wake skill small, since a bot loads it on every wake", () => {
    assert.ok(wake.length <= 4000, `the wake skill is ${wake.length} characters`);
    assert.ok(skill.length <= 20000, `the main skill is ${skill.length} characters`);
  });

  it("point at each other: a wake loads the wake skill, and the setup routine prompt says so", () => {
    assert.match(skill, /On a watcher wake[^\n]*load the `grokbot-dispatcher-wake` skill instead/);
    assert.match(skill, /Load the grokbot-dispatcher-wake skill and follow it/);
    assert.match(wake, /`grokbot-dispatcher` skill/);
    assert.match(read(path.join(ROOT, "docs", "bot-setup.md")), /Load the grokbot-dispatcher-wake skill and follow it/);
  });

  it("are listed where the docs tell a bot to save them", () => {
    for (const doc of ["README.md", path.join("docs", "install.md"), path.join("docs", "bot-setup.md")]) {
      const text = read(path.join(ROOT, doc));
      for (const name of SKILL_NAMES) assert.ok(text.includes(`skills/${name}/SKILL.md`), `${doc} links the ${name} skill`);
    }
  });
});
