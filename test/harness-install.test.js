// `harness install`, `update`, `uninstall`, `status`, `check`, `try` and `allow` (lib/harness/install/, lib/cli/commands/
// harness.js): what a user's own settings look like after each, and which folders are theirs to change.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { run } from "../lib/cli/commands/harness.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { hooksFor, runIn } from "../lib/harness/install/hooks.js";
import { installState, withHooks } from "../lib/harness/install/merge.js";
import { hooksReady } from "../lib/harness/install/ready.js";
import { codexTrust } from "../lib/harness/install/codex-trust.js";
import { stableNode } from "../lib/harness/install/index.js";
import { findGrant } from "../lib/state/harness-grants.js";
import { withHome } from "./cli-env.js";
import { CLAUDE_SESSION_UUID } from "./fixtures.js";
import { makeApp, writeFiles } from "./harness-helpers.js";
import { tempHome } from "./helpers/temp.js";
import { refusal } from "./repo-helpers.js";

const WHERE = { node: "/usr/local/bin/node", script: "/opt/grokbot-dispatcher/bin/harness-hook.mjs" };
const OWN_CLAUDE = { matcher: "Bash", hooks: [{ type: "command", command: "my-own-check" }] };
const OWN_STOP = { hooks: [{ type: "command", command: "say done" }] };

/** A home with both CLIs' folders, holding `files`, and the command run in it with Codex's trust faked. */
function device(files = {}) {
  const home = tempHome("gd-install-", { real: true });
  writeFiles(home, { ".claude/keep": "", ".codex/keep": "", ...files });
  const trusted = [];
  const deps = {
    ...WHERE,
    env: {},
    userHome: home,
    isWorktree: () => false,
    codexTrust: async () => (trusted.length ? "trusted" : "needs-trust"),
    trustCodexHooks: async (dir) => (trusted.push(dir), "trusted"),
  };
  const harness = (line, more = {}) => withHome(home, () => run(parseArgv(["harness", ...line]), "harness", { ...deps, ...more }));
  const read = (name) => JSON.parse(readFileSync(path.join(home, name), "utf8"));
  return { home, harness, read, trusted };
}

const byCli = (out) => Object.fromEntries(out.homes.map((h) => [h.cli, h]));

describe("harness install", () => {
  it("checks trust through a Windows CLI shim in a path with spaces", { skip: process.platform !== "win32" }, async () => {
    const d = device({
      "CLI tools/codex.cmd": '@echo off\r\nif not "%~1"=="app-server" exit /b 1\r\n"%NODE_BIN%" "%~dp0server.cjs"\r\n',
      "CLI tools/server.cjs": `
        require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
          const { id, method } = JSON.parse(line);
          if (!id) return;
          const hooks = [{ source: "user", command: "harness-hook.mjs", trustStatus: "trusted", enabled: true }];
          const result = method === "hooks/list" ? { data: [{ hooks }] } : {};
          process.stdout.write(JSON.stringify({ id, result }) + "\\n");
        });`,
    });
    const bin = path.join(d.home, "CLI tools", "codex.cmd");
    assert.equal(await codexTrust(path.join(d.home, ".codex"), { bin, env: { ...process.env, NODE_BIN: process.execPath } }), "trusted");
  });

  it("adds the hooks next to the user's own, in both CLIs, and a second run changes nothing", async () => {
    const d = device({
      ".claude/settings.json": { model: "opus", env: { A: "1" }, hooks: { PreToolUse: [OWN_CLAUDE], Notification: [OWN_STOP] } },
      ".codex/hooks.json": { description: "mine", hooks: { Stop: [OWN_STOP] } },
    });
    const out = byCli(await d.harness(["install"]));
    assert.deepEqual([out.claude.action, out.codex.action], ["installed", "installed"]);
    const claude = d.read(".claude/settings.json");
    assert.equal(claude.model, "opus");
    assert.deepEqual(claude.env, { A: "1" });
    assert.deepEqual(claude.hooks.PreToolUse[0], OWN_CLAUDE, "the user's own stay first, as they were");
    assert.deepEqual(claude.hooks.Notification, [OWN_STOP]);
    const codex = d.read(".codex/hooks.json");
    assert.equal(codex.description, "mine");
    assert.deepEqual(codex.hooks.Stop[0], OWN_STOP);
    assert.equal(codex.hooks.Stop.length, 2);

    const before = readFileSync(path.join(d.home, ".claude/settings.json"), "utf8");
    const again = byCli(await d.harness(["install"]));
    assert.deepEqual([again.claude.action, again.codex.action], ["unchanged", "unchanged"]);
    assert.equal(readFileSync(path.join(d.home, ".claude/settings.json"), "utf8"), before);
  });

  it("uninstalls to exactly what was there before", async () => {
    const files = { ".claude/settings.json": { model: "opus", hooks: { PreToolUse: [OWN_CLAUDE] } }, ".codex/hooks.json": { hooks: { Stop: [OWN_STOP] } } };
    const d = device(files);
    await d.harness(["install"]);
    const out = byCli(await d.harness(["uninstall"]));
    assert.deepEqual([out.claude.action, out.codex.action], ["removed", "removed"]);
    for (const [name, text] of Object.entries(files)) assert.deepEqual(d.read(name), text);
    assert.equal(byCli(await d.harness(["uninstall"])).claude.action, "unchanged");
  });

  it("keeps the file's indent, mode and link, and a copy of it", async () => {
    const d = device({ "dotfiles/claude.json": '{\n\t"model": "opus"\n}\n' });
    const real = path.join(d.home, "dotfiles", "claude.json");
    if (process.platform !== "win32") {
      chmodSync(real, 0o600);
      symlinkSync(real, path.join(d.home, ".claude", "settings.json"));
    } else writeFileSync(path.join(d.home, ".claude", "settings.json"), readFileSync(real));
    const { claude } = byCli(await d.harness(["install"]));
    const text = readFileSync(path.join(d.home, ".claude", "settings.json"), "utf8");
    assert.match(text, /^\{\n\t"model": "opus",\n\t"hooks"/);
    assert.ok(text.endsWith("}\n"));
    assert.equal(readFileSync(claude.backup, "utf8"), '{\n\t"model": "opus"\n}\n');
    if (process.platform !== "win32") {
      assert.equal(statSync(real).mode & 0o777, 0o600);
      assert.match(readFileSync(real, "utf8"), /harness-hook/, "the file the link leads to was changed");
    }
  });

  it("leaves a file it can't read alone, says so, and still does the other CLI", async () => {
    const broken = '{ "model": "opus", // mine\n}';
    const d = device({ ".claude/settings.json": broken, ".codex/hooks.json": { hooks: {} } });
    const out = await d.harness(["install"]);
    assert.equal(out.ok, false);
    assert.match(byCli(out).claude.error, /left as it is: it is not valid JSON/);
    assert.equal(byCli(out).codex.action, "installed");
    assert.equal(readFileSync(path.join(d.home, ".claude/settings.json"), "utf8"), broken);
    const odd = device({ ".claude/settings.json": { hooks: { Stop: "not a list" } } });
    assert.match(byCli(await odd.harness(["install"])).claude.error, /`hooks\.Stop` is not a list/);
  });

  it("doesn't take a settings file it can't open for an empty one", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const d = device({ ".claude/settings.json": { model: "opus" } });
    const file = path.join(d.home, ".claude", "settings.json");
    chmodSync(file, 0o000);
    assert.match(byCli(await d.harness(["install"])).claude.error, /can't be read \(EACCES\)/);
    chmodSync(file, 0o600);
    assert.deepEqual(d.read(".claude/settings.json"), { model: "opus" });
    const gone = device();
    symlinkSync(path.join(gone.home, "not-mounted", "claude.json"), path.join(gone.home, ".claude", "settings.json"));
    assert.match(byCli(await gone.harness(["install"])).claude.error, /a link to a file that isn't there/);
  });

  it("changes nothing with --dry-run, and refuses to point hooks into a worktree", async () => {
    const d = device();
    assert.equal(byCli(await d.harness(["install", "--dry-run"])).claude.action, "installed");
    assert.equal(existsSync(path.join(d.home, ".claude", "settings.json")), false);
    const e = await refusal(() => d.harness(["install"], { isWorktree: () => true }));
    assert.equal(e.code, "harness-from-worktree");
    assert.equal(byCli(await d.harness(["install", "--force"], { isWorktree: () => true })).claude.action, "installed");
  });

  it("asks for trust in Codex, and records it only with --trust", async () => {
    const d = device();
    const first = byCli(await d.harness(["install"])).codex;
    assert.equal(first.trust, "needs-trust");
    assert.match(first.notes[0], /\/hooks.*--trust/);
    assert.deepEqual(d.trusted, []);
    assert.equal(byCli(await d.harness(["install", "--trust"])).codex.trust, "trusted");
    assert.deepEqual(d.trusted, [path.join(d.home, ".codex")]);
    const down = byCli(await d.harness(["status"], { codexTrust: async () => { throw new Error("codex is not installed"); } })).codex;
    assert.deepEqual([down.state, down.trust, down.trustError], ["installed", "unknown", "codex is not installed"]);
  });
});

describe("harness update", () => {
  it("brings an older install up to date where it stands, and adds it nowhere else", async () => {
    const old = { type: "command", command: "/old/node", args: ["/old/bin/harness-hook.mjs", "claude"] };
    const d = device({ ".claude/settings.json": { hooks: { Stop: [{ hooks: [old] }, OWN_STOP], PreToolUse: [{ matcher: "Bash", hooks: [OWN_CLAUDE.hooks[0], old] }], PostToolUse: [{ hooks: [old] }] } } });
    assert.equal(byCli(await d.harness(["status"])).claude.state, "outdated");
    const out = await d.harness(["update"]);
    assert.deepEqual(out.homes.map((h) => [h.cli, h.action]), [["claude", "updated"]]);
    const { hooks } = d.read(".claude/settings.json");
    assert.equal(hooks.Stop[0].hooks[0].command, WHERE.node);
    assert.deepEqual(hooks.Stop[1], OWN_STOP, "the user's own keeps its place");
    assert.deepEqual(hooks.PreToolUse[0], OWN_CLAUDE, "one they put in their own group is taken out of it");
    assert.equal(hooks.PostToolUse, undefined, "an event no longer used is gone");
    assert.equal(existsSync(path.join(d.home, ".codex", "hooks.json")), false);
  });

  it("says so when the node or the script they run is gone", async () => {
    const d = device({ "bin/node": "", "bin/harness-hook.mjs": "" });
    const at = { node: path.join(d.home, "bin", "node"), script: path.join(d.home, "bin", "harness-hook.mjs") };
    await d.harness(["install"], at);
    const notes = async () => Object.values(byCli(await d.harness(["status"], at))).map((h) => (h.notes ?? []).filter((n) => /is gone/.test(n)).length);
    assert.deepEqual(await notes(), [0, 0]);
    rmSync(at.node);
    assert.deepEqual(await notes(), [1, 1]);
    rmSync(at.script);
    assert.deepEqual(await notes(), [2, 2]);
  });

  it("and uninstall reach an account switched off in T3 since, where install adds none", async () => {
    const d = device({ ".claude-two/keep": "" });
    const t3 = (enabled) => writeFiles(d.home, { ".t3/userdata/settings.json": { providerInstances: { two: { driver: "claudeAgent", enabled, config: { homePath: "~/.claude-two" } } } } });
    const has = () => existsSync(path.join(d.home, ".claude-two", "settings.json")) && JSON.stringify(d.read(".claude-two/settings.json")).includes("harness-hook");
    t3(false);
    await d.harness(["install"]);
    assert.equal(has(), false);
    t3(true);
    await d.harness(["install"]);
    assert.equal(has(), true);
    t3(false);
    const out = await d.harness(["uninstall"]);
    assert.equal(has(), false);
    assert.ok(out.homes.some((h) => h.home.endsWith(".claude-two") && h.action === "removed"));
    assert.equal(out.skipped, undefined);
  });

  it("says when a Codex hook of the user's own changed its place, as Codex then asks about it again", async () => {
    const wanted = hooksFor("codex", WHERE);
    const { settings } = withHooks({}, wanted);
    settings.hooks.Stop.push(OWN_STOP);
    const d = device({ ".codex/hooks.json": settings });
    const { codex } = byCli(await d.harness(["uninstall"]));
    assert.match(codex.notes[0], /your own Stop hooks moved up a place/);
    assert.deepEqual(d.read(".codex/hooks.json"), { hooks: { Stop: [OWN_STOP] } });
    assert.equal(installState(settings, wanted), "installed", "a user's hook after ours is no reason to change anything");
  });
});

describe("where the hooks go", () => {
  const t3 = (providerInstances) => ({ ".t3/userdata/settings.json": { providerInstances } });
  const homes = async (d, env = {}) => {
    const out = await d.harness(["status"], { env });
    return { on: out.homes.map((h) => [h.cli, path.relative(d.home, h.home), h.accounts]), off: (out.skipped ?? []).map((h) => [path.relative(d.home, h.home), h.reason]) };
  };

  it("is every account T3 runs, once a folder, and not the ones switched off", async () => {
    const d = device({
      ...t3({
        claudeAgent: { driver: "claudeAgent" },
        claudeTwo: { driver: "claudeAgent", enabled: false, config: { homePath: "~/.claude-two" } },
        codexA: { driver: "codex", config: { homePath: "~/.codex-work" } },
        codexB: { driver: "codex", config: { homePath: "~/.codex-work/" } },
        gone: { driver: "codex", config: { homePath: "~/.codex-gone" } },
        other: { driver: "antigravity" },
      }),
      ".claude-two/keep": "",
      ".codex-work/keep": "",
    });
    // T3's folder and `~` are the home's: read with it set.
    const { on, off } = await homes(d);
    assert.deepEqual(on, [["claude", ".claude", ["claudeAgent"]], ["codex", ".codex-work", ["codexA", "codexB"]], ["codex", ".codex", ["codex"]]]);
    assert.deepEqual(off, [[".claude-two", "switched off in T3 Code"], [".codex-gone", "no such folder"]]);
  });

  it("has T3's built-in accounts, which its settings only list once they are changed", async () => {
    const extra = { claude_work: { driver: "claudeAgent", config: { homePath: "~/.claude-work" } } };
    const d = device({ ...t3(extra), ".claude-work/keep": "" });
    assert.deepEqual((await homes(d)).on, [["claude", ".claude-work", ["claude_work"]], ["claude", ".claude", ["claudeAgent"]], ["codex", ".codex", ["codex"]]]);
    const off = device({ ...t3({ ...extra, claudeAgent: { driver: "claudeAgent", enabled: false } }), ".claude-work/keep": "" });
    const found = await homes(off);
    assert.deepEqual(found.on.map((h) => h[1]), [".claude-work", ".codex"]);
    assert.deepEqual(found.off, [[".claude", "switched off in T3 Code"]]);
    // T3 without settings of the user's.
    const bare = device();
    await bare.harness(["install"]);
    assert.equal(await withHome(bare.home, () => hooksReady({ providerInstanceId: "claudeAgent" }, { env: {}, userHome: bare.home })), true);
  });

  it("is the CLIs' own folders without T3, and the one their variables name", async () => {
    const d = device({ ".claude-mine/keep": "" });
    assert.deepEqual((await homes(d)).on, [["claude", ".claude", []], ["codex", ".codex", []]]);
    assert.deepEqual((await homes(d, { CLAUDE_CONFIG_DIR: path.join(d.home, ".claude-mine") })).on[0], ["claude", ".claude-mine", []]);
  });

  it("is the one --home names, if it is a CLI's", async () => {
    const d = device({ ".codex-two/keep": "", "stuff/keep": "" });
    const out = await d.harness(["install", "--home", path.join(d.home, ".codex-two")]);
    assert.deepEqual(out.homes.map((h) => h.home), [path.join(d.home, ".codex-two")]);
    assert.equal(existsSync(path.join(d.home, ".codex", "hooks.json")), false);
    assert.equal((await refusal(() => d.harness(["install", "--home", path.join(d.home, "stuff")]))).code, "harness-home-unknown");
  });

  it("says which accounts run the hooks, for a task sent to one", async () => {
    const d = device({
      ...t3({ claudeAgent: { driver: "claudeAgent" }, claudeTwo: { driver: "claudeAgent", config: { homePath: "~/.claude-two" } }, codexA: { driver: "codex" }, other: { driver: "antigravity" } }),
      ".claude-two/keep": "",
    });
    const ready = (target) => withHome(d.home, () => hooksReady(target, { env: {}, userHome: d.home, checkTrust: async () => "trusted" }));
    assert.equal(await ready({ providerInstanceId: "claudeAgent" }), false, "not installed yet");
    await d.harness(["install", "--home", path.join(d.home, ".claude")]);
    await d.harness(["install", "--home", path.join(d.home, ".codex")]);
    assert.equal(await ready({ providerInstanceId: "claudeAgent" }), true);
    assert.equal(await ready({ providerInstanceId: "claudeTwo" }), false);
    assert.equal(await ready({ driverKind: "claudeAgent" }), false, "it may be the account without them");
    for (const target of [{ providerInstanceId: "other" }, { providerInstanceId: "nobody" }, { driverKind: "antigravity" }]) assert.equal(await ready(target), false);

    assert.equal(await ready({ providerInstanceId: "codexA" }), false, "Codex runs none before the user trusts them");
    const key = `${path.join(d.home, ".codex", "hooks.json")}:pre_tool_use:0:0`;
    const config = (more) => writeFiles(d.home, { ".codex/config.toml": `${more}\n[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "abc"\n` });
    config("");
    assert.equal(await ready({ providerInstanceId: "codexA" }), true);
    assert.equal(await ready({ driverKind: "codex" }), true);
    const installed = d.read(".codex/hooks.json");
    writeFiles(d.home, { ".codex/hooks.json": withHooks({}, hooksFor("codex", { ...WHERE, platform: "darwin" })).settings });
    const windows = { platform: "win32", env: {}, userHome: d.home, checkTrust: async () => "trusted" };
    assert.equal(await withHome(d.home, () => hooksReady({ providerInstanceId: "codexA" }, windows)), false, "the old command has a trust record but cannot run");
    const updated = withHooks(installed, hooksFor("codex", { ...WHERE, platform: "win32" })).settings;
    writeFiles(d.home, { ".codex/hooks.json": updated });
    const migrated = (checkTrust) => withHome(d.home, () => hooksReady({ providerInstanceId: "codexA" }, { ...windows, checkTrust }));
    assert.equal(await migrated(async () => "needs-trust"), false, "updating without trust leaves the old trust key");
    assert.equal(await migrated(async () => { throw new Error("unavailable"); }), false);
    assert.equal(await migrated(async () => "trusted"), true);
    writeFiles(d.home, { ".codex/hooks.json": installed });
    config("[features]\nhooks = false");
    assert.equal(await ready({ providerInstanceId: "codexA" }), false);
    writeFiles(d.home, { ".claude/settings.json": { ...d.read(".claude/settings.json"), disableAllHooks: true } });
    assert.equal(await ready({ providerInstanceId: "claudeAgent" }), false);
  });

  it("runs the node on PATH that leads to this one, which an upgrade keeps", { skip: process.platform === "win32" }, () => {
    const d = device({ "bin/keep": "" });
    const link = path.join(d.home, "bin", path.basename(process.execPath));
    symlinkSync(process.execPath, link);
    assert.equal(stableNode({ env: { PATH: `/nowhere${path.delimiter}${path.dirname(link)}` } }), link);
    assert.equal(stableNode({ env: { PATH: "/nowhere" } }), process.execPath);
    const shell = path.join(d.home, "fnm_multishells", "123_456", "bin");
    writeFiles(shell, { keep: "" });
    symlinkSync(process.execPath, path.join(shell, path.basename(process.execPath)));
    assert.equal(stableNode({ env: { PATH: shell } }), process.execPath, "one a version manager makes for a shell goes with it");
  });
});

describe("the hooks themselves", () => {
  it("run only for what a guard or rule looks at, without a shell in Claude Code", () => {
    const claude = hooksFor("claude", WHERE);
    for (const [, group] of claude) for (const h of group.hooks) assert.deepEqual([h.command, h.args[0]], [WHERE.node, WHERE.script]);
    const tools = claude.filter(([event]) => event === "PreToolUse").map(([, g]) => g);
    assert.ok(tools.every((g) => g.matcher), "no PreToolUse hook runs for every tool");
    const reads = tools.find((g) => g.matcher === "Read");
    assert.ok(reads.hooks.every((h) => /^Read\(\/\/\*\*\//.test(h.if)), "a Read starts one only for a file that may hold a credential");
    // As Claude Code matches them, like a .gitignore: `**` takes folders with a dot too.
    const globs = reads.hooks.map((h) => new RegExp(`^${h.if.slice("Read(//".length, -1).replace(/\./g, "\\.").replace(/\*\*\/?/g, ".*")}$`));
    for (const secret of [".git-credentials", ".netrc", ".claude-work/.credentials.json", ".codex/auth.json", ".t3/userdata/secrets/key", ".grokbot-dispatcher/notify.json", ".grokbot-dispatcher/a.token", "app/.lfsconfig"]) {
      assert.ok(globs.some((re) => re.test(`home/me/${secret}`)), `every file the guard knows starts it: ${secret}`);
    }
  });

  it("match Codex's tools under either name of T3's server, and quote paths with spaces", () => {
    const where = { node: "C:\\Program Files\\nodejs\\node.exe", script: "C:\\Users\\me\\Alex's $app\\bin\\harness-hook.mjs" };
    const codex = hooksFor("codex", { ...where, platform: "win32" });
    assert.equal(codex[0][1].hooks[0].command, "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\me\\Alex''s $app\\bin\\harness-hook.mjs' codex");
    const old = withHooks({}, hooksFor("codex", { ...where, platform: "darwin" })).settings;
    assert.equal(old.hooks.Stop[0].hooks[0].command, `"${where.node}" "${where.script}" codex`);
    assert.deepEqual(runIn(old), where);
    const updated = withHooks(old, codex).settings;
    assert.deepEqual(runIn(updated), where);
    assert.equal(installState(updated, codex), "installed");
    const matches = (tool) => codex.some(([event, g]) => event === "PreToolUse" && new RegExp(g.matcher).test(tool));
    for (const tool of ["Bash", "apply_patch", "mcp__t3-code__delegate_task", "mcp__t3_code__delegate_task", "mcp__t3-code__t3_thread_launch"]) assert.ok(matches(tool), tool);
    for (const tool of ["update_plan", "mcp__other__Bash", "mcp__t3-code__t3_thread_read"]) assert.ok(!matches(tool), tool);
  });
});

describe("harness status, check, try and allow", () => {
  const rules = { merge: "lead", rules: [{ id: "start-rule", start: true, text: "Base on main." }, { id: "pr", command: ["gh pr create"], text: "Attach a screenshot." }, { id: "pub", command: ["npm publish"], before: true, text: "Check the version." }] };

  it("status shows the guards, the rules files and what was stopped last", async () => {
    const d = device({ ".grokbot-dispatcher/harness-rules.json": { off: ["force-push"] } });
    const { app } = makeApp({ rules });
    const out = await d.harness(["status", "--repo-path", app]);
    assert.equal(out.guards.find((g) => g.id === "force-push").off, true);
    assert.deepEqual([out.repoRules.rules, out.repoRules.merge, out.repoRules.chars.start], [3, "lead", "Base on main.".length]);
    assert.deepEqual(out.recent, []);
  });

  it("check passes a good file and fails one with mistakes, naming them", async () => {
    const d = device();
    assert.equal((await d.harness(["check", "--repo-path", makeApp({ rules }).app])).ok, true);
    writeFiles(d.home, { "bad.json": { rules: [{ id: "x-rule", text: "x" }] } });
    const bad = await d.harness(["check", "--file", path.join(d.home, "bad.json")]);
    assert.equal(bad.ok, false);
    assert.match(bad.problems[0], /needs a trigger/);
  });

  it("try says what a thread would be told and remembers nothing", async () => {
    const d = device();
    const { app } = makeApp({ rules, worktree: true });
    const tryIt = (...line) => d.harness(["try", "--repo-path", app, ...line]);
    assert.deepEqual([(await tryIt("--start")).outcome, (await tryIt("--start")).text], ["told", "Rules:\n- Base on main."]);
    assert.deepEqual((await tryIt("--command", "gh pr create")).rules, ["repo/pr"]);
    assert.equal((await tryIt("--command", "npm publish")).outcome, "held once");
    assert.deepEqual((await tryIt("--command", "git stash")).guards, ["shared-stash"]);
    assert.equal((await tryIt("--edit", "a.txt")).outcome, "nothing said");
    assert.equal(existsSync(path.join(d.home, ".grokbot-dispatcher", "harness")), false);
  });

  it("allow gives the allowance the message names, and warns about a guard nobody knows", async () => {
    const d = device();
    const out = await d.harness(["allow", "force-push", "--session", CLAUDE_SESSION_UUID, "--reason", "Alex asked"]);
    assert.equal(out.once, true);
    assert.equal((await withHome(d.home, () => findGrant({ session: CLAUDE_SESSION_UUID, guard: "force-push" }))).reason, "Alex asked");
    assert.match((await d.harness(["allow", "force-psh", "--session", CLAUDE_SESSION_UUID, "--reason", "x"])).warnings[0], /No guard "force-psh"/);
    assert.equal((await refusal(() => d.harness(["nonsense"]))).code, "harness-action-unknown");
  });
});
