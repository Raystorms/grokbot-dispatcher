#!/usr/bin/env node
/**
 * How much a thread is told with the harness, against a brief that carries every rule (docs/harness.md, "What it saves").
 * Replays the calls of a few typical threads through the real hook in a throwaway repository with the example rules
 * (docs/examples/harness-rules.json), and adds up what the hook put in front of each. "Before" is the same rules and
 * the same guards as a list, as leads pasted it into every brief. With `--time`, also how long one hook takes.
 *
 *   node scripts/harness-compare.mjs [--rules <file>] [--time]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const rulesFile = args.includes("--rules") ? path.resolve(args[args.indexOf("--rules") + 1]) : path.join(ROOT, "docs", "examples", "harness-rules.json");

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "harness-compare-")));
process.env.GROKBOT_DISPATCHER_HOME = path.join(dir, "data");
const { runHook } = await import("../lib/harness/hook.js");
const { GUARDS } = await import("../lib/harness/guards/index.js");
const { fleetFiles, readRulesFile } = await import("../lib/harness/rules-file.js");

const app = path.join(dir, "game-repo");
for (const d of ["src", "game/ProjectSettings", "game/Assets/Game", ".grokbot-dispatcher"]) mkdirSync(path.join(app, d), { recursive: true });
writeFileSync(path.join(app, "game/ProjectSettings/ProjectVersion.txt"), "6000\n");
writeFileSync(path.join(app, "src/cart.ts"), "export {};\n");
cpSync(rulesFile, path.join(app, ".grokbot-dispatcher/rules.json"));
const git = (...a) => execFileSync("git", ["-c", "user.name=Alex", "-c", "user.email=alex@example.com", ...a], { cwd: app, stdio: "ignore" });
git("init", "-q", "-b", "epic/shop");
git("add", ".");
git("commit", "-q", "-m", "start");

const bash = (command) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
const edit = (file) => ({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: path.join(app, file) } });
const start = { hook_event_name: "SessionStart", source: "startup" };
const prompt = (text) => ({ hook_event_name: "UserPromptSubmit", prompt: text });
const LAND = [bash("git add src game && git commit -m 'Change'"), bash("git push -u origin HEAD"), bash("gh pr create --fill"), bash("gh pr create --fill")];

/** What each thread does, as its CLI reports it. */
const THREADS = {
  "web change": [start, prompt("Fix the cart total."), bash("rg total src"), edit("src/cart.ts"), edit("src/cart.ts"), bash("npm test -- --target cart"), ...LAND],
  "scene change with a Unity test run": [start, prompt("Add a market stall."), edit("game/Assets/Game/Stall.cs"), bash("Unity -batchmode -runTests -projectPath game"), bash("Unity -batchmode -runTests -projectPath game"), ...LAND],
  "review, no changes": [start, prompt("Review PR 12."), bash("gh pr diff 12"), bash("rg cart src"), bash("git log --oneline")],
  "same as the first, compacted once": [start, prompt("Fix the cart total."), edit("src/cart.ts"), { ...start, source: "compact" }, edit("src/cart.ts"), bash("npm test -- --target cart"), ...LAND],
};

const repo = readRulesFile(rulesFile);
const fleet = fleetFiles();
const listed = [...fleet, repo].flatMap((f) => [...f.rules.map((r) => r.text), ...f.guards.map((g) => `Never: ${g.reason}`)]);
const before = ["Rules:", ...listed, ...GUARDS.map((g) => `Never: ${g.about}.`)].join("\n- ").length;

const rows = [];
for (const [name, events] of Object.entries(THREADS)) {
  let after = 0;
  for (const event of events) {
    const out = (await runHook("claude", { session_id: name.replace(/\W/g, "-"), cwd: app, ...event }, { fleet, env: {} }))?.hookSpecificOutput;
    after += (out?.additionalContext ?? out?.permissionDecisionReason ?? "").length;
  }
  rows.push({ thread: name, before, after, saved: `${Math.round((1 - after / before) * 100)}%` });
}

/** Milliseconds for one run of `argv`, the median and the slowest of 20 (after 3 to warm the disk cache). */
function timed(argv, input = "") {
  const ms = [];
  for (let i = 0; i < 23; i++) {
    const from = performance.now();
    spawnSync(process.execPath, argv, { input, cwd: app });
    if (i >= 3) ms.push(performance.now() - from);
  }
  ms.sort((a, b) => a - b);
  return { median: Math.round(ms[10]), slowest: Math.round(ms.at(-1)) };
}

const hook = [path.join(ROOT, "bin", "harness-hook.mjs"), "claude"];
const input = (event) => JSON.stringify({ session_id: "timing", cwd: app, ...event });
const time = args.includes("--time")
  ? { unit: "ms", "node alone": timed(["-e", "0"]), "a command": timed(hook, input(bash("ls"))), "an edit": timed(hook, input(edit("src/cart.ts"))), "a guard that asks git": timed(hook, input(bash("git reset --hard"))), "a commit": timed(hook, input(LAND[0])) }
  : undefined;
rmSync(dir, { recursive: true, force: true });
process.stdout.write(`${JSON.stringify({ ok: true, unit: "characters", rules: repo.rules.length + repo.guards.length, threads: rows, ...(time ? { time } : {}) }, null, 2)}\n`);
