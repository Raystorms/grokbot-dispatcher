// `batch`: several commands in one call, each checked as if run alone, one combined JSON result.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_STEPS, parseBatch, run, splitCommandLine } from "../lib/cli/commands/batch.js";
import { fail } from "../lib/cli/output.js";
import { preloadCommands } from "../lib/cli/run-command.js";
import { BOT_ID } from "./fixtures.js";
import { cliEnv } from "./cli-env.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "grokbot-dispatcher.mjs");

/** The CLI in an empty home with `input` on stdin: its one JSON object and exit code. */
function cli(args, input) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-batch-"));
  const r = spawnSync(process.execPath, [BIN, ...args], { env: cliEnv(home), input, encoding: "utf8", timeout: 30_000 });
  return { code: r.status, json: JSON.parse(r.stdout), home };
}

/** A runCommand that records each step's parsed argv and answers from `answers` by command name. */
function fakeRun(answers) {
  const ran = [];
  const runCommand = async (parsed) => {
    const cmd = parsed.positional[0];
    ran.push({ cmd, values: parsed.values, flags: parsed.flags });
    const a = answers[cmd];
    return typeof a === "function" ? a(parsed) : a;
  };
  return { runCommand, ran };
}

describe("batch input", () => {
  it("splits a line as a shell would: quotes, escaped quotes, and Windows backslashes kept", () => {
    assert.deepEqual(splitCommandLine(`send --bot b --text "fix \\"it\\" now" --x 'a b'`), ["send", "--bot", "b", "--text", 'fix "it" now', "--x", "a b"]);
    assert.deepEqual(splitCommandLine(String.raw`worktree --repo-path C:\Users\me\app ""`), ["worktree", "--repo-path", String.raw`C:\Users\me\app`, ""]);
    assert.throws(() => splitCommandLine(`send --text "open`), /unclosed " quote/);
  });

  it("takes one command per line or a JSON array, skips blanks and comments, and drops a leading program name", () => {
    const steps = parseBatch(`# settle, then launch\n\ngrokbot-dispatcher settle --bot b --thread t\n["send","--bot","b","--text","two\\nlines"]\n`);
    assert.deepEqual(steps, [
      { line: 3, argv: ["settle", "--bot", "b", "--thread", "t"] },
      { line: 4, argv: ["send", "--bot", "b", "--text", "two\nlines"] },
    ]);
    assert.throws(() => parseBatch("# nothing\n"), /no commands/);
    assert.throws(() => parseBatch('["send", 1]'), /line 1: a JSON line is an array of strings/);
    assert.throws(() => parseBatch(Array(MAX_STEPS + 1).fill("threads").join("\n")), /at most 50/);
  });
});

describe("batch text blocks (<<WORD)", () => {
  it("launches several threads, each with a many-line prompt, in one batch", async () => {
    const text = [
      "launch --bot b --title 'Fix tests' --prompt <<P1",
      "Fix the failing tests.",
      "",
      '# Keep "quotes", and this line, as they are.',
      "  indented too",
      "P1",
      "launch --bot b --title Docs --worktree --prompt <<P2",
      "Update the docs.",
      "",
      "P2",
      "settle --bot b --thread th_0",
    ].join("\n");
    assert.deepEqual(parseBatch(text), [
      { line: 1, argv: ["launch", "--bot", "b", "--title", "Fix tests", "--prompt", 'Fix the failing tests.\n\n# Keep "quotes", and this line, as they are.\n  indented too'] },
      { line: 7, argv: ["launch", "--bot", "b", "--title", "Docs", "--worktree", "--prompt", "Update the docs."] },
      { line: 11, argv: ["settle", "--bot", "b", "--thread", "th_0"] },
    ]);
    const { runCommand, ran } = fakeRun({ launch: (p) => ({ ok: true, threadId: `th_${p.values.title}` }), settle: { ok: true } });
    const out = await run({ values: {}, flags: {} }, "batch", { input: text, runCommand });
    assert.equal(out.ok, true);
    assert.deepEqual(ran.map((r) => [r.cmd, r.values.prompt ?? null]), [
      ["launch", 'Fix the failing tests.\n\n# Keep "quotes", and this line, as they are.\n  indented too'],
      ["launch", "Update the docs."],
      ["settle", null],
    ]);
  });

  it("refuses a block with no end line, or an empty one, naming the line", () => {
    assert.throws(() => parseBatch("send --bot b --thread t --prompt <<P\nhello\n"), /line 1: no line P ends the text/);
    assert.throws(() => parseBatch("send --bot b --thread t --prompt <<P\n\nP\n"), /line 1: the text <<P starts is empty/);
    // Inside quotes it is just text.
    assert.deepEqual(parseBatch("send --prompt '<<P'")[0].argv, ["send", "--prompt", "<<P"]);
  });
});

describe("batch run", () => {
  it("runs every step in order and gives each one's result", async () => {
    const { runCommand, ran } = fakeRun({ settle: { ok: true, settled: true }, launch: { ok: true, threadId: "th_2" } });
    const out = await run({ values: {}, flags: {} }, "batch", { input: "settle --bot b --thread th_1\nlaunch --bot b --title next\n", runCommand });
    assert.deepEqual(ran.map((r) => [r.cmd, r.values.bot]), [["settle", "b"], ["launch", "b"]]);
    assert.equal(out.ok, true);
    assert.deepEqual([out.ran, out.failed, out.skipped], [2, 0, 0]);
    assert.deepEqual(out.steps.map((s) => [s.step, s.line, s.command, s.result]), [
      [1, 1, "settle", { ok: true, settled: true }],
      [2, 2, "launch", { ok: true, threadId: "th_2" }],
    ]);
  });

  it("a step without --bot takes the batch's (and its --any-thread), listings too; a step's own --bot wins", async () => {
    const { runCommand, ran } = fakeRun({ send: { ok: true, landed: "started" }, settle: { ok: true }, store: { ok: true }, threads: { ok: true }, sessions: { ok: true }, "keep-open": { ok: true } });
    const input = "send --thread th_1 --prompt hi\nsettle --bot other --thread th_2\nstore\nstore --search fix\nthreads\nsessions\nkeep-open --thread th_1\n";
    const out = await run({ values: { bot: "b" }, flags: { "any-thread": true } }, "batch", { input, runCommand });
    assert.equal(out.ok, true, "the send no longer fails with \"send requires --bot\"");
    assert.deepEqual(ran.map((r) => [r.cmd, r.values.bot, r.flags["any-thread"] ?? false]), [
      ["send", "b", true],
      ["settle", "other", true],
      // A listing in a batch with --bot lists the bot's own (a lead's `threads --active` step needs no --bot).
      // A plain store is its summary: there --bot would be a search filter.
      ["store", undefined, false],
      ["store", "b", false],
      ["threads", "b", false],
      ["sessions", "b", false],
      // keep-open refuses --any-thread: a batch's never reaches it.
      ["keep-open", "b", false],
    ]);
    // Without a batch --bot nothing is added: the step is checked as if run alone.
    const bare = fakeRun({ send: { ok: true } });
    await run({ values: {}, flags: {} }, "batch", { input: "send --thread th_1 --prompt hi\n", runCommand: bare.runCommand });
    assert.equal(bare.ran[0].values.bot, undefined);
    assert.equal(bare.ran[0].flags["any-thread"], undefined);
  });

  it("loads every step's command before the first step runs (a step may replace the install's files)", async () => {
    const order = [];
    const out = await run({ values: {}, flags: {} }, "batch", {
      input: "sync --repo-path /Users/me/dev/myrepo\nsend --bot\nsetup ui\nhelp send\nlaunch --bot b --title next\nsync --check\n",
      preloadCommands: async (names) => {
        order.push(["preload", ...names]);
        return {};
      },
      runCommand: async (parsed) => {
        order.push(parsed.positional[0]);
        return { ok: true };
      },
    });
    // A line that doesn't parse (--bot without a value), or that a batch refuses (setup, help), loads nothing; it
    // fails on its own turn.
    assert.deepEqual(order, [["preload", "sync", "launch", "sync"], "sync"]);
    assert.equal(out.steps[1].result.ok, false);
  });

  it("a step whose command couldn't be loaded up front fails on its turn and isn't loaded again", async () => {
    const { runCommand, ran } = fakeRun({ sync: { ok: true }, store: { ok: true } });
    const out = await run({ values: {}, flags: { "keep-going": true } }, "batch", {
      input: "sync --check\nlaunch --bot b --title next\nstore --check\n",
      preloadCommands: async () => ({ launch: new Error("Cannot find module launch.js") }),
      runCommand,
    });
    assert.deepEqual(ran.map((r) => r.cmd), ["sync", "store"]);
    assert.deepEqual(out.steps.map((s) => [s.command, s.result]), [
      ["sync", { ok: true }],
      ["launch", { ok: false, error: "Cannot find module launch.js" }],
      ["store", { ok: true }],
    ]);
  });

  it("preloadCommands loads each command once and only the steps those commands run, and names what couldn't be loaded", async () => {
    const loaded = [];
    const gone = new Error("Cannot find module");
    const deps = {
      modules: {
        store: async () => loaded.push("store"),
        gate: async () => {
          throw gone;
        },
        send: async () => loaded.push("send"),
        hook: async () => loaded.push("hook"),
      },
      loadEnsureThreadStore: async () => loaded.push("thread store"),
      loadEnsureWatcherRunning: async () => loaded.push("supervisor"),
    };
    // Unknown names are skipped; no command here starts the watcher, so its supervisor isn't loaded.
    assert.deepEqual(await preloadCommands(["store", "store", "nosuch", "gate"], deps), { gate: gone });
    assert.deepEqual(loaded.sort(), ["store", "thread store"]);
    loaded.length = 0;
    assert.deepEqual(await preloadCommands(["hook"], deps), {});
    assert.deepEqual(loaded, ["hook"]);
    loaded.length = 0;
    assert.deepEqual(await preloadCommands(["send", "store"], deps), {});
    assert.deepEqual(loaded.sort(), ["send", "store", "supervisor", "thread store"]);
    // A command is unloaded when a step around it is: the supervisor here, which store doesn't use.
    const noSupervisor = { ...deps, loadEnsureWatcherRunning: async () => Promise.reject(gone) };
    assert.deepEqual(await preloadCommands(["send", "store"], noSupervisor), { send: gone });
    // The real modules load, without running anything.
    assert.deepEqual(await preloadCommands(["store", "nosuch", "gate", "threads"]), {});
  });

  it("stops at the first failure, unless --keep-going", async () => {
    const answers = {
      send: () => {
        const e = new Error("thread gone");
        e.code = "thread-gone";
        throw e;
      },
      compact: { ok: true },
      // A command that calls fail(): it fails its step and doesn't end the process.
      read: () => fail("read requires a thread id and --bot <id>"),
    };
    const input = "send --bot b --thread t\nread\ncompact --bot b --thread t\n";
    const first = fakeRun(answers);
    const stopped = await run({ values: {}, flags: {} }, "batch", { input, runCommand: first.runCommand });
    assert.equal(stopped.ok, false);
    assert.deepEqual(first.ran.map((r) => r.cmd), ["send"]);
    assert.deepEqual([stopped.ran, stopped.failed, stopped.skipped], [1, 1, 2]);
    assert.deepEqual(stopped.steps[0].result, { ok: false, error: "thread gone", code: "thread-gone" });

    const all = fakeRun(answers);
    const kept = await run({ values: {}, flags: { "keep-going": true } }, "batch", { input, runCommand: all.runCommand });
    assert.deepEqual(all.ran.map((r) => r.cmd), ["send", "read", "compact"]);
    assert.deepEqual([kept.ok, kept.ran, kept.failed, kept.skipped], [false, 3, 2, 0]);
    assert.deepEqual(kept.steps[1].result, { ok: false, error: "read requires a thread id and --bot <id>" });
    assert.deepEqual(kept.steps[2].result, { ok: true });
  });

  it("redacts a step's command name as it does its error", async () => {
    const { runCommand } = fakeRun({});
    const out = await run({ values: {}, flags: {} }, "batch", { input: "password=synthetic-example --bot b\n", runCommand: async (p) => runCommand(p).then(() => fail(`Unknown command "${p.positional[0]}"`)) });
    assert.equal(out.steps[0].command, "password=[redacted]");
    assert.doesNotMatch(JSON.stringify(out), /synthetic-example/);
  });

  it("refuses help, a nested batch and the long-running commands as steps, and a step's bad flags fail that step", async () => {
    const { runCommand, ran } = fakeRun({});
    const out = await run({ values: {}, flags: { "keep-going": true } }, "batch", { input: "batch\nwatch\nhelp send\nsend --help\nsend --bot\nsetup ui\nhook --backend claude\n", runCommand });
    assert.equal(ran.length, 0);
    assert.deepEqual(out.steps.map((s) => s.result.ok), Array(7).fill(false));
    assert.match(out.steps[0].result.error, /batch can't run in a batch/);
    assert.match(out.steps[2].result.error, /can't be help/);
    assert.match(out.steps[4].result.error, /Missing value for --bot/);
  });
});

describe("batch from the CLI", () => {
  it("checks each step's --bot as if run alone, prints one JSON object and exits 1 on a failed step", () => {
    const r = cli(["batch"], `store --check\nthreads --bot CoreBot\nstore --check\n`);
    assert.equal(r.code, 1);
    assert.equal(r.json.ok, false);
    assert.deepEqual(r.json.steps.map((s) => [s.command, s.result.ok]), [["store", true], ["threads", false]]);
    assert.equal(r.json.steps[1].result.code, "bot-id-invalid");
    assert.equal(r.json.skipped, 1);
  });

  it("batch --bot reaches each step through the CLI: a send step needs no --bot of its own", () => {
    const r = cli(["batch", "--bot", BOT_ID], "send --thread th_1 --prompt hi\n");
    // Past the --bot check: in this empty home it stops at the missing T3 key, not at "send requires --bot".
    assert.doesNotMatch(r.json.steps[0].result.error, /requires --bot/);
    assert.match(r.json.steps[0].result.error, /No T3 API key/);
    // An invalid batch --bot is refused before any step runs, as for any command.
    const bad = cli(["batch", "--bot", "CoreBot"], "threads\n");
    assert.equal(bad.json.code, "bot-id-invalid");
  });

  it("reads --file, and exits 0 when every step passed", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-batch-file-"));
    const file = path.join(dir, "steps.txt");
    writeFileSync(file, `store --check\n["store","--search","--bot","${BOT_ID}"]\n`);
    const r = cli(["batch", "--file", file], "");
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.deepEqual(r.json.steps.map((s) => [s.command, s.result.ok]), [["store", true], ["store", true]]);
    assert.deepEqual(r.json.steps[1].result.threads, []);
  });

  it("an unknown step command fails that step with the help pointer", () => {
    const r = cli(["batch"], "bogus\n");
    assert.equal(r.code, 1);
    assert.deepEqual([r.json.steps[0].result.error, /help <command>/.test(r.json.steps[0].result.hint)], ['Unknown command "bogus"', true]);
  });
});
