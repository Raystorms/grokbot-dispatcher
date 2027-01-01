// Rule routing (lib/harness/): which rules a thread is given, when, and how often, for both CLIs, and how a rules file
// with mistakes is read.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { fleetFiles, parseRules } from "../lib/harness/rules-file.js";
import { OTHER_CLAUDE_SESSION_UUID } from "./fixtures.js";
import { makeApp, session, writeFiles } from "./harness-helpers.js";
import { gitIn } from "./repo-helpers.js";

const RULES = {
  rules: [
    { id: "base", start: true, text: "Branch from origin/development." },
    { id: "live-test", prompt: ["\\blive test\\b"], text: "Live tests use mock channels." },
    { id: "pr", command: ["gh pr create"], text: "A pull request needs a screenshot." },
    { id: "no-strings", edit: ["src/**/*.{ts,tsx}"], text: "No hardcoded user-facing strings." },
    { id: "no-media", commit: ["*.{png,mp4}"], text: "Media stays out of git." },
    { id: "full-suite", command: ["npm test", "npm run test"], argsNot: ["--target"], branch: ["epic/*"], text: "An epic branch runs targeted tests only." },
    { id: "engine", command: ["engine-cli"], repoHas: ["*/engine.json"], text: "One engine at a time." },
    { id: "release", command: ["npm publish"], before: true, text: "Check the version first." },
  ],
};

for (const cli of ["claude", "codex"]) {
  describe(`rule routing in ${cli}`, () => {
    it("gives each rule when it applies and no other", async () => {
      const t = session(makeApp({ rules: RULES }), { cli });
      assert.equal((await t.start()).text, "Rules in app:\n- Branch from origin/development.");
      assert.equal((await t.prompt("fix the login page")).raw, null);
      assert.match((await t.prompt("then live test it")).text, /mock channels/);
      assert.match((await t.edit("src/ui/page.tsx")).text, /^Rules for this in app:\n- No hardcoded/);
      assert.equal((await t.edit("docs/page.md")).raw, null);
      assert.match((await t.command("git add -A && gh pr create --fill")).text, /screenshot/);
      assert.equal((await t.command("gh pr view 3")).raw, null);
    });

    it("gives a rule once a session, and again after the context was compacted", async () => {
      const where = makeApp({ rules: RULES });
      const t = session(where, { cli });
      assert.match((await t.command("gh pr create")).text, /screenshot/);
      assert.equal((await t.command("gh pr create")).raw, null);
      assert.match((await session(where, { cli, id: OTHER_CLAUDE_SESSION_UUID }).command("gh pr create")).text, /screenshot/, "another session has not seen it");
      assert.equal((await t.start("resume")).text, "Rules in app:\n- Branch from origin/development.");
      assert.equal((await t.start("resume")).raw, null, "a resumed session still has what it was given");
      assert.equal((await t.command("gh pr create")).raw, null);
      await t.start("compact");
      assert.match((await t.command("gh pr create")).text, /screenshot/);
    });

    it("holds a `before` rule's call once, then lets it through", async () => {
      const t = session(makeApp({ rules: RULES }), { cli });
      const held = await t.command("npm publish");
      assert.equal(held.denied, true);
      assert.match(held.text, /^Held once so this is read before it runs:\n- Check the version first\./);
      assert.equal((await t.command("npm publish")).raw, null);
    });
  });
}

describe("what a rule's conditions look at", () => {
  it("is the branch, what the repository has, and the words after the command", async () => {
    const where = makeApp({ rules: RULES });
    const t = session(where);
    assert.equal((await t.command("npm test")).raw, null, "not on main");
    gitIn(where.app, "checkout", "-q", "-b", "epic/shop");
    assert.equal((await t.command("npm test -- --target cart")).raw, null, "not with a target");
    assert.match((await t.command("npm test")).text, /targeted tests only/);
    assert.equal((await t.command("engine-cli build")).raw, null);
    writeFiles(where.app, { "game/engine.json": {} });
    assert.match((await t.command("engine-cli build")).text, /One engine/);
  });

  it("is the files a commit would take, and git is asked only then", async () => {
    const where = makeApp({ rules: RULES });
    writeFiles(where.app, { "shot.png": "x", "b.txt": "b" });
    gitIn(where.app, "add", "b.txt");
    const t = session(where);
    assert.equal((await t.command("git commit -m x")).raw, null);
    assert.match((await t.command("git add shot.png && git commit -m x")).text, /Media stays out/);
    const fresh = async (line) => {
      const s = session(where);
      await s.start("compact");
      return (await s.command(line)).text;
    };
    writeFiles(where.app, { "art/a.png": "x", "docs/notes.md": "n" });
    gitIn(where.app, "add", "-N", "art/a.png");
    assert.match(await fresh("git commit -m x art/a.png"), /Media/, "a path given to the commit itself");
    assert.match(await fresh("cd art && git add a.png && git commit -m x"), /Media/, "a path from the folder it is run in");
    assert.match(await fresh("git add -A && git commit -m x"), /Media/);
    for (const line of ["git add -A docs && git commit -m x", 'git commit -m "art/a.png"', "git commit -m x b.txt"]) assert.equal(await fresh(line), "", line);
    const noGit = session(where, { id: OTHER_CLAUDE_SESSION_UUID, deps: { git: () => assert.fail("git was started") } });
    await noGit.command("ls && npm test");
    await noGit.edit("src/a.ts");
  });

  it("is the repository the action is in, not the one the session started in", async () => {
    const other = makeApp({ rules: { rules: [{ id: "here", command: ["make"], text: "The other repository's rule." }] } });
    const t = session(makeApp({ rules: RULES }));
    assert.match((await t.command(`cd "${other.app}" && make`)).text, /The other repository's rule/);
    assert.equal((await t.command("make")).raw, null);
  });

  it("is each repository's own, also where two use one id", async () => {
    const rules = (text) => ({ rules: [{ id: "base", command: ["make"], text }, { id: "before-pr", command: ["gh pr create"], before: true, text }] });
    const [a, b] = [makeApp({ rules: rules("Rule of A.") }), makeApp({ rules: rules("Rule of B.") })];
    const t = session(a);
    const inB = (line) => t.command(`cd "${b.app}" && ${line}`);
    assert.match((await t.command("make")).text, /Rule of A/);
    assert.match((await inB("make")).text, /Rule of B/);
    assert.equal((await inB("make")).raw, null);
    assert.ok((await t.command("gh pr create")).denied);
    assert.ok((await inB("gh pr create")).denied);
    assert.equal((await inB("gh pr create")).denied, false);
  });

  it("is the platform", () => {
    const { rules, problems } = parseRules(JSON.stringify({ rules: [{ id: "on-windows", start: true, platform: "windows", text: "x" }, { id: "on-vax", start: true, platform: "vax", text: "x" }] }));
    assert.deepEqual(rules.map((r) => r.platform), [["win32"]]);
    assert.match(problems[0], /on-vax.*windows, mac or linux/);
  });
});

describe("more rules than one event can carry", () => {
  const text = (n) => `Rule ${n}. ${"x".repeat(900)}`;
  const where = makeApp({ rules: { rules: Array.from({ length: 12 }, (_, n) => ({ id: `r${n}`, start: true, text: text(n) })) } });
  const given = (out) => [...out.text.matchAll(/^- Rule (\d+)\./gm)].map((m) => Number(m[1]));

  it("come whole, the rest with the next events, each once", async () => {
    const t = session(where);
    const got = [given(await t.start()), given(await t.prompt("Go on.")), given(await t.command("ls"))];
    assert.ok(got[0].length > 1 && got[0].length < 12);
    assert.deepEqual(got.flat(), Array.from({ length: 12 }, (_, n) => n));
    assert.equal((await t.command("ls")).raw, null);
    assert.ok(!(await t.start("compact")).text.includes("…"), "none is cut");
  });

  it("one longer than that is cut, not held back for good", async () => {
    const t = session(makeApp({ rules: { rules: [{ id: "long", start: true, text: "y".repeat(7_000) }, { id: "next", start: true, text: "Short." }] } }));
    assert.match((await t.start()).text, /y…$/);
    assert.match((await t.prompt("Go on.")).text, /Short\./);
  });
});

describe("whose rules apply", () => {
  it("a worktree from before the file has its main checkout's", async () => {
    const where = makeApp({ worktree: true });
    writeFiles(where.app, { ".grokbot-dispatcher/rules.json": RULES });
    assert.match((await session(where, { cwd: where.wt }).start()).text, /Branch from origin/);
  });

  it("the fleet's come first, everywhere, and a repository can't turn them off", async () => {
    const fleet = { rules: [{ id: "disk", command: ["make"], text: "Downloads go on the big drive." }] };
    const where = makeApp({ fleet, rules: { rules: [{ id: "disk", command: ["make"], text: "And this repository's." }], off: ["disk"] } });
    const { text } = await session(where).command("make");
    assert.ok(text.indexOf("Downloads go") < text.indexOf("And this"), "both are given, though they share an id");
    assert.match((await session(where, { id: OTHER_CLAUDE_SESSION_UUID }).start()).text, /a repository can't turn a fleet guard off/);
  });

  it("the fleet's own file turns off what ships with the tool", async () => {
    const where = makeApp({ files: { "game/ProjectSettings/ProjectVersion.txt": "6000" } });
    const { text } = await session(where).command("Unity -batchmode -quit");
    assert.match(text, /one editor at a time/);
    assert.match(text, /`node ".*bin.grokbot-dispatcher\.mjs" compute run --`/, "with a command that runs as it is");
    const off = makeApp({ files: { "game/ProjectSettings/ProjectVersion.txt": "6000" }, fleet: { off: ["unity-background"] } });
    assert.equal((await session(off).command("Unity -batchmode -quit")).raw, null);
  });

  it("outside any repository only the fleet's do", async () => {
    const where = makeApp({ fleet: { rules: [{ id: "disk", command: ["make"], text: "Downloads go on the big drive." }] } });
    assert.match((await session(where, { cwd: where.root }).command("make")).text, /^Rules for this:\n- Downloads/);
  });
});

describe("a rules file with mistakes", () => {
  it("keeps the entries that are right and says what is wrong with the others", () => {
    const { rules, guards, problems } = parseRules(
      JSON.stringify({
        rule: [],
        rules: [
          { id: "good", start: true, text: "x" },
          { id: "good", start: true, text: "again" },
          { id: "no-trigger", text: "x" },
          { id: "typo", comand: ["ls"], text: "x" },
          { id: "bad-re", command: ["ls"], args: ["("], text: "x" },
          { id: "No Id", start: true, text: "x" },
          { start: true },
          "text",
          { id: "args-alone", start: true, args: ["x"], text: "x" },
        ],
        guards: [{ id: "no-reason", command: ["ls"] }, { id: "h1", command: ["ls"], reason: "x", allow: "anyone" }, { id: "h2", prompt: ["x"], reason: "x" }, { id: "h3", command: ["ls"], reason: "x", instead: ["a", "b"] }, { id: "h4", command: ["ls"], reason: "x", instead: " " }, { id: "fine", command: ["ls"], reason: "x" }],
        merge: "anyone",
      }),
    );
    assert.deepEqual(rules.map((r) => r.id), ["good"]);
    assert.deepEqual(guards.map((g) => g.id), ["fine"]);
    for (const re of [/unknown field `rule`/, /repeats an `id`/, /no-trigger.*needs a trigger/, /typo.*`comand`/, /bad-re.*not a regular expression/, /needs an `id`/, /is not an object/, /args-alone.*need a `command`/, /needs a `reason`/, /self or owner/, /h2.*unknown field `prompt`/, /h3.*`instead` takes a text/, /h4.*`instead` takes a text/, /`merge` takes only/]) {
      assert.ok(problems.some((p) => re.test(p)), `${re} in ${problems.join(" | ")}`);
    }
    assert.match(parseRules("{ nope").problems[0], /not valid JSON/);
    assert.match(parseRules("[]").problems[0], /not a JSON object/);
    assert.deepEqual(parseRules("\uFEFF{}").problems, []);
  });

  it("tells the thread at its start, and stops nothing", async () => {
    const t = session(makeApp({ files: { ".grokbot-dispatcher/rules.json": "{ nope" } }));
    assert.match((await t.start()).text, /rules\.json has mistakes, so part of it is ignored \(`node .* harness check --repo-path/);
    assert.equal((await t.command("ls")).raw, null);
  });

  it("the shipped file has none, and the fleet's may be missing", () => {
    const where = makeApp();
    const files = fleetFiles({ own: path.join(where.home, "none.json") });
    assert.equal(files.length, 1);
    assert.deepEqual(files[0].problems, []);
    rmSync(where.home, { recursive: true });
  });
});
