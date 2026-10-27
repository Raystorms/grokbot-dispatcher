import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addedLines, formatFinding, scanDiff, scanLine, scanMessage, scanPath, scanText, scanTree } from "../scripts/privacy-scan.mjs";
import { THREAD_UUID } from "./fixtures.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const rules = (text, file = "lib/x.js") => scanLine(text, { file }).map((f) => f.rule);

// Strings the public check would flag are built at run time, so this file itself stays clean.
const at = "@";
const realName = "jdoe";

describe("public personal-info scan", () => {
  it("flags a home path with a real-looking user name", () => {
    assert.deepEqual(rules(`const p = "C:\\\\Users\\\\${realName}\\\\repo";`), ["home-path"]);
    assert.deepEqual(rules(`C:\\Users\\${realName}\\AppData`), ["home-path"]);
    assert.deepEqual(rules(`c:/users/${realName}/x`), ["home-path"]);
    assert.deepEqual(rules(`cd /Users/${realName}/code`), ["home-path"]);
    assert.deepEqual(rules(`"/home/${realName}/.config"`), ["home-path"]);
    assert.deepEqual(rules(`/mnt/c/Users/${realName}/repo`), ["home-path"]);
    assert.deepEqual(rules(`/var/home/${realName}`), ["home-path"]);
    assert.deepEqual(rules(`/Volumes/Data/Users/${realName}`), ["home-path"]);
    assert.deepEqual(rules(`file:///Users/${realName}/x`), ["home-path"]);
  });

  it("allows the neutral example home paths and placeholders", () => {
    for (const ok of [
      "C:\\\\Users\\\\me\\\\.t3",
      "C:\\Users\\me\\AppData",
      "/Users/me/code",
      "/home/runner/work",
      "/Users/You/x",
      "C:\\Users\\user",
      "C:\\Users\\<name>\\x",
      "/Users/$USER/x",
      "https://example.com/home/page",
      "import x from './components/users/list.js'",
      "http://localhost:3000/users/42",
      "docs/home/guide.md",
    ]) {
      assert.deepEqual(rules(ok), [], ok);
    }
  });

  it("flags real email addresses but not noreply or reserved example domains", () => {
    assert.deepEqual(rules(`mail ${realName}${at}gmail.com`), ["email"]);
    assert.deepEqual(rules(`${realName}${at}corp.example.co`), ["email"]);
    for (const ok of [
      `18138329+someone${at}users.noreply.github.com`,
      `me${at}example.com`,
      `a${at}sub.example.org`,
      `x${at}host.test`,
      `x${at}nowhere.invalid`,
      "npm i left-pad@1.3.0",
      "git clone git@github.com:owner/repo.git",
      `mark-template${at}2x.png`,
      `icon${at}1.5x.webp`,
      "@types/node",
    ]) {
      assert.deepEqual(rules(ok), [], ok);
    }
  });

  it("flags token-shaped strings", () => {
    assert.deepEqual(rules(`token = "ghp_${"a1".repeat(18)}"`), ["github-token"]);
    assert.deepEqual(rules(`key: xai-${"Ab9".repeat(10)}`), ["api-key"]);
    assert.deepEqual(rules(`AKIA${"ABCDEFGH23456789"}`), ["aws-key"]);
    assert.deepEqual(rules(`-----BEGIN OPENSSH ${"PRIVATE"} KEY-----`), ["private-key"]);
    assert.deepEqual(rules(`eyJ${"a".repeat(10)}.eyJ${"b".repeat(10)}.${"c".repeat(10)}`), ["jwt"]);
    assert.deepEqual(rules(`Authorization: Bearer ${"Zx9".repeat(10)}`), ["bearer"]);
    assert.deepEqual(rules("headers.Authorization = `Bearer ${token}`"), []);
  });

  it("allows UUIDs only in the shared fixtures file", () => {
    assert.deepEqual(rules(`id: "${THREAD_UUID}"`), ["uuid"]);
    assert.deepEqual(rules(`id: "${THREAD_UUID}"`, "test/fixtures.js"), []);
    assert.deepEqual(scanMessage(`Fix thread ${THREAD_UUID}`, "abc").map((f) => f.rule), ["uuid"]);
  });

  it("uses the allowlist only for the listed file and text", () => {
    const guid = ["258EAFA5", "E914", "47DA", "95CA", "C5AB0DC85B11"].join("-");
    assert.deepEqual(rules(guid, "test/launch-retry.test.js"), []);
    assert.deepEqual(rules(guid, "test/other.test.js"), ["uuid"]);
  });

  it("scans only added lines of a diff, with new-file line numbers, and never echoes the match", () => {
    const diff = [
      "diff --git a/lib/a.js b/lib/a.js",
      "--- a/lib/a.js",
      "+++ b/lib/a.js",
      "@@ -3,2 +3,0 @@",
      `-const old = "/Users/${realName}";`,
      "@@ -10,0 +9,3 @@",
      "+const ok = 1;",
      `+const home = "/Users/${realName}/x";`,
      "++++ looks like a header but is content",
      "diff --git a/new file.txt b/new file.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new file.txt\t",
      "@@ -0,0 +1 @@",
      `+${realName}${at}gmail.com`,
      "diff --git a/scripts/privacy-rules.mjs b/scripts/privacy-rules.mjs",
      "--- a/scripts/privacy-rules.mjs",
      "+++ b/scripts/privacy-rules.mjs",
      "@@ -1,0 +1 @@",
      `+  { rule: "uuid", text: "${THREAD_UUID}" },`,
      `+  { rule: "bearer", text: "Bearer ${"abcdefghijklmnopqrstuvwxyz0123"}" },`,
      `diff --git a/docs/${realName}${at}gmail.com.md b/docs/${realName}${at}gmail.com.md`,
      "--- /dev/null",
      `+++ b/docs/${realName}${at}gmail.com.md`,
      "@@ -0,0 +1 @@",
      "+fine",
    ].join("\n");
    assert.deepEqual(
      addedLines(diff).map((a) => `${a.file}:${a.line}`),
      ["lib/a.js:9", "lib/a.js:10", "lib/a.js:11", "new file.txt:1", "scripts/privacy-rules.mjs:1", "scripts/privacy-rules.mjs:2", `docs/${realName}${at}gmail.com.md:1`],
    );
    const found = scanDiff(diff);
    assert.deepEqual(found.map((f) => `${f.file}:${f.line} ${f.rule}`), [`docs/${realName}${at}gmail.com.md:undefined email`, "lib/a.js:10 home-path", "new file.txt:1 email", "scripts/privacy-rules.mjs:1 uuid"]);
    for (const f of found) assert.ok(!formatFinding(f).includes(realName), formatFinding(f));
    assert.equal(formatFinding(found[0]), "file name docs/***: looks like personal info (email)");
  });

  it("masks every match in a file name", () => {
    assert.deepEqual(scanPath(`a/${realName}${at}gmail.com/C_Users/b.txt`).map(formatFinding), ["file name a/***/C_Users/b.txt: looks like personal info (email)"]);
    assert.deepEqual(scanPath("lib/ok.js"), []);
  });

  it("masks a personal-looking file name in findings about its contents, and reads quoted names", () => {
    const diff = [
      `diff --git a/notes/${realName}${at}gmail.com.md b/notes/${realName}${at}gmail.com.md`,
      "--- /dev/null",
      `+++ b/notes/${realName}${at}gmail.com.md`,
      "@@ -0,0 +1 @@",
      `+id ${THREAD_UUID}`,
      'diff --git "a/test/x\\"y.js" "b/test/x\\"y.js"',
      "--- /dev/null",
      '+++ "b/test/x\\"y.js"',
      "@@ -0,0 +1 @@",
      `+id ${THREAD_UUID}`,
    ].join("\n");
    const out = scanDiff(diff).map(formatFinding);
    assert.deepEqual(out, [
      "file name notes/***: looks like personal info (email)",
      "notes/***:1:4: looks like personal info (uuid)",
      'test/x\\"y.js:1:4: looks like personal info (uuid)',
    ]);
  });

  it("scans the names of empty and binary new files, which get no +++ line", () => {
    const diff = [
      `diff --git a/notes/${realName}${at}gmail.com b/notes/${realName}${at}gmail.com`,
      "new file mode 100644",
      "index 0000000..e69de29",
      "diff --git a/img/photo.png b/img/photo.png",
      "new file mode 100644",
      "Binary files /dev/null and b/img/photo.png differ",
    ].join("\n");
    assert.deepEqual(scanDiff(diff).map(formatFinding), ["file name notes/***: looks like personal info (email)"]);
  });

  it("reports commit message findings by commit and line", () => {
    const [f] = scanMessage(`Title\n\nReported by ${realName}${at}gmail.com`, "0123456789abcdef");
    assert.equal(formatFinding(f), "commit 0123456789 message line 3: looks like personal info (email)");
    assert.deepEqual(scanText("C:\\Users\\me\r\nok", "README.md"), []);
  });

  it("finds nothing in this checkout", () => {
    assert.deepEqual(scanTree(ROOT).map(formatFinding), []);
  });
});

describe("local denylist hooks", () => {
  const HOOKS = path.join(ROOT, ".githooks");

  function repo() {
    const dir = mkdtempSync(path.join(tmpdir(), "denylist-hooks-"));
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_") && k !== "GROKBOT_DISPATCHER_DENYLIST") env[k] = v;
    const home = path.join(dir, "home");
    mkdirSync(home);
    Object.assign(env, { HOME: home, USERPROFILE: home });
    const work = path.join(dir, "work");
    mkdirSync(work);
    const run = (args, extraEnv = {}) =>
      spawnSync("git", ["-c", "user.name=Alex", "-c", `user.email=alex${at}example.com`, "-c", "commit.gpgsign=false", ...args], {
        cwd: work,
        env: { ...env, ...extraEnv },
        encoding: "utf8",
      });
    execFileSync("git", ["init", "-q"], { cwd: work, env });
    execFileSync("git", ["config", "core.hooksPath", HOOKS], { cwd: work, env });
    const write = (rel, text) => {
      mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
      writeFileSync(path.join(work, rel), text);
    };
    return { dir, home, work, run, write };
  }

  it("blocks staged additions with a denylisted string, naming file and line but not the string", () => {
    const r = repo();
    const list = path.join(r.dir, "deny.txt");
    writeFileSync(list, "# private\r\nZebulon Quux\r\n\r\n");
    r.write("notes.txt", "one\ntwo\nhi zebulon QUUX\n");
    r.run(["add", "."]);
    const res = r.run(["commit", "-qm", "add notes"], { GROKBOT_DISPATCHER_DENYLIST: list });
    assert.notEqual(res.status, 0, res.stderr);
    assert.match(res.stderr, /notes\.txt:3 \(denylist line 2\)/);
    assert.doesNotMatch(res.stderr, /zebulon/i);
  });

  it("reads a denylist saved with a BOM and refuses one saved as UTF-16", () => {
    const r = repo();
    const bom = path.join(r.dir, "bom.txt");
    writeFileSync(bom, "﻿zebulon quux\r\n");
    const utf16 = path.join(r.dir, "utf16.txt");
    writeFileSync(utf16, Buffer.from("﻿zebulon quux\r\n", "utf16le"));
    r.write("a.txt", "zebulon quux\n");
    r.run(["add", "."]);
    const res = r.run(["commit", "-qm", "a"], { GROKBOT_DISPATCHER_DENYLIST: bom });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /a\.txt:1 \(denylist line 1\)/);
    const res16 = r.run(["commit", "-qm", "a"], { GROKBOT_DISPATCHER_DENYLIST: utf16 });
    assert.notEqual(res16.status, 0);
    assert.match(res16.stderr, /UTF-16/);
  });

  it("masks a denylisted string in a file name", () => {
    const r = repo();
    const list = path.join(r.dir, "deny.txt");
    writeFileSync(list, "quuxcorp\n");
    r.write("docs/QuuxCorp-notes.md", "plain\n");
    r.run(["add", "."]);
    const res = r.run(["commit", "-qm", "docs"], { GROKBOT_DISPATCHER_DENYLIST: list });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /file name docs\/\*\*\*-notes\.md/);
    assert.doesNotMatch(res.stderr, /quuxcorp/i);
  });

  it("blocks a commit message with a denylisted string and reads the default path under ~/.config", () => {
    const r = repo();
    mkdirSync(path.join(r.home, ".config", "grokbot-dispatcher"), { recursive: true });
    writeFileSync(path.join(r.home, ".config", "grokbot-dispatcher", "denylist.txt"), "zebulon quux\n");
    r.write("a.txt", "fine\n");
    r.run(["add", "."]);
    const res = r.run(["commit", "-qm", "Fix\n\nThanks Zebulon Quux"]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /commit message line 3 \(denylist line 1\)/);
    assert.doesNotMatch(res.stderr, /zebulon/i);
  });

  it("checks comment-looking lines that git keeps with -m, and the names of empty files", () => {
    const r = repo();
    const list = path.join(r.dir, "deny.txt");
    writeFileSync(list, "zebulon\n");
    r.write("ok.txt", "fine\n");
    r.run(["add", "."]);
    const msg = r.run(["commit", "-qm", "Fix", "-m", "# thanks Zebulon"], { GROKBOT_DISPATCHER_DENYLIST: list });
    assert.notEqual(msg.status, 0);
    assert.match(msg.stderr, /commit message line 3/);
    r.write("Zebulon.txt", "");
    r.run(["add", "."]);
    const empty = r.run(["commit", "-qm", "empty"], { GROKBOT_DISPATCHER_DENYLIST: list });
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /file name \*\*\*\.txt/);
  });

  it("does nothing, silently, without a denylist", () => {
    const r = repo();
    r.write("a.txt", "hi zebulon quux\n");
    r.run(["add", "."]);
    const res = r.run(["commit", "-qm", "zebulon quux"], { GROKBOT_DISPATCHER_DENYLIST: path.join(r.dir, "missing.txt") });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "");
  });
});
