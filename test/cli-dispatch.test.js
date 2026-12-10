import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandHelp, commandHelpFor } from "../lib/cli/help.js";
import { ownCommandHelp } from "../lib/cli/help-entry.js";
import { COMMAND_MODULES, COMMANDS, WATCHER_COMMANDS } from "../lib/cli/commands/index.js";
import { NOT_IN_BATCH } from "../lib/cli/commands/batch.js";
import { captureFailures } from "../lib/cli/output.js";
import { cliEnv } from "./cli-env.js";
import { loadsIn, withoutComments } from "./import-scan.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "grokbot-dispatcher.mjs");

/** Run the CLI in an empty home (no T3, no watcher); stdout's one JSON object and the exit code. */
function cli(args) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-dispatch-"));
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: cliEnv(home), encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, json: JSON.parse(stdout), stderr });
    });
  });
}

/** Run the CLI in an empty home; its plain stdout and exit code. */
function cliText(args) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-dispatch-"));
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: cliEnv(home), encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
      resolve({ code: error ? error.code : 0, stdout });
    });
  });
}

/** Each command, run without its required options, fails with its own usage message (it was dispatched). */
const USAGE_ERRORS = {
  project: 'project requires subcommand "add"',
  thread: "thread requires <id>",
  read: "read requires a thread id and --bot <id>",
  launch: "launch requires --bot --project --instance --model --title",
  send: "send requires --bot <id> and --thread <id>",
  compact: "compact requires --bot <id> and --thread <id>",
  interrupt: "interrupt requires --bot <id> and --thread <id>",
  stop: "stop requires --bot <id> and --thread <id>",
  answer: "answer requires --bot <id> and --thread <id>",
  approve: "approve requires --bot <id> and --thread <id>",
  model: "model requires --bot <id> and --thread <id>",
  settle: "settle requires --bot <id> and --thread <id>",
  unsettle: "unsettle requires --bot <id> and --thread <id>",
  archive: "archive requires --bot <id> and --thread <id>",
  unarchive: "unarchive requires --bot <id> and --thread <id>",
  snooze: "snooze requires --bot <id> and --thread <id>",
  unsnooze: "unsnooze requires --bot <id> and --thread <id>",
  rename: "rename requires --bot <id> and --thread <id>",
  fork: "fork requires --bot <id> and --thread <id>",
  "auto-resume": "auto-resume requires --bot <id> and --thread <id>",
  takeover: "takeover requires --bot <id> and --thread <id>",
  handback: "handback requires --bot <id> and --thread <id>",
  worktree: "worktree requires --bot <id> and --repo-path <path>",
  notify: "notify requires subcommand",
  setup: 'setup requires subcommand "ui"',
  bot: 'bot needs "list" or "migrate"',
  pick: "pick requires --difficulty <1-5> or --role <review>",
};

describe("CLI dispatch", () => {
  /** The command names the help's "Commands:" section lists. */
  function helpCommands() {
    const listed = new Set();
    const lines = commandHelp().split("\n");
    for (const line of lines.slice(lines.indexOf("Commands:") + 1)) {
      // "  name ..." and "  a | b ..." lines; continuation lines are indented further.
      const m = line.match(/^ {2}([a-z][a-z-]*(?: \| [a-z][a-z-]*)*)(?:\s|$)/);
      if (m) for (const name of m[1].split(" | ")) listed.add(name);
    }
    return listed;
  }

  it("the help lists exactly the commands the CLI runs", () => {
    const listed = helpCommands();
    for (const name of ["auth", "projects", "threads", "usage", "watch", "settle", "unarchive"]) assert.ok(listed.has(name), name);
    assert.deepEqual([...listed].filter((name) => !Object.hasOwn(COMMANDS, name)), [], "listed in the help but not run");
    assert.deepEqual(Object.keys(COMMANDS).filter((name) => !listed.has(name)), [], "run but not listed in the help");
    for (const name of [...Object.keys(USAGE_ERRORS), ...WATCHER_COMMANDS]) assert.ok(Object.hasOwn(COMMANDS, name), name);
  });

  it("every command's module loads and has a run()", async () => {
    for (const [name, load] of Object.entries(COMMAND_MODULES)) assert.equal(typeof (await load()).run, "function", name);
  });

  it("a name that shares a module is run as itself, and a command gets the deps it is called with", async () => {
    // Refused before anything is read or sent: the refusal names the command the module was told it is.
    for (const name of ["settle", "unsettle", "archive", "unarchive", "snooze", "unsnooze", "takeover", "handback"]) {
      const parsed = { positional: [name], values: {}, flags: {}, lists: {} };
      await assert.rejects(captureFailures(() => COMMANDS[name](parsed, name)), (e) => e.message.startsWith(`${name} requires --bot`), name);
    }
    const out = await COMMANDS.batch({ positional: ["batch"], values: {}, flags: {}, lists: {} }, "batch", {
      input: "store --check\n",
      runCommand: async (parsed) => ({ ok: true, ran: parsed.positional[0] }),
    });
    assert.deepEqual(out.steps.map((step) => step.result), [{ ok: true, ran: "store" }]);
  });

  describe("what a command loads", () => {
    const ROOT = path.join(path.dirname(BIN), "..");
    /** Every file `rel` loads before it runs anything: its static imports, and theirs. */
    function loadedWith(rel, seen = new Set()) {
      if (seen.has(rel)) return seen;
      seen.add(rel);
      const file = path.join(ROOT, rel);
      assert.ok(existsSync(file), rel);
      for (const next of loadsIn(readFileSync(file, "utf8"), rel, { dynamic: false })) loadedWith(next, seen);
      return seen;
    }
    // lib/backend/default.js is the default backend's name alone (lib/paths.js reads it).
    const heavy = (rel) => (rel.startsWith("lib/backend/") && rel !== "lib/backend/default.js") || rel.startsWith("lib/watcher/") || rel.startsWith("lib/setup-ui/");

    it("the CLI's start loads no command, backend or watcher: only the command that runs does", () => {
      const loaded = [...loadedWith("bin/grokbot-dispatcher.mjs")];
      assert.ok(loaded.includes("lib/cli/commands/index.js"));
      assert.deepEqual(loaded.filter((rel) => rel.startsWith("lib/cli/commands/") && rel !== "lib/cli/commands/index.js"), []);
      assert.deepEqual(loaded.filter(heavy), []);
      assert.ok(!loaded.includes("lib/state/thread-store.js"));
      assert.ok(!loaded.includes("lib/state/thread-store-migrate.js"));
    });

    it("a hook event loads no backend, watcher or thread store", () => {
      const loaded = [...loadedWith("lib/cli/commands/hook.js")];
      assert.deepEqual(loaded.filter(heavy), []);
      assert.ok(!loaded.includes("lib/state/thread-store.js"));
      assert.ok(!loaded.includes("lib/state/thread-store-migrate.js"));
    });

    it("nothing a batch can run loads a module when it runs, so a batch has all its code before its first step", () => {
      // preloadCommands loads each step's command module and, with it, what that imports; a module loaded later
      // (after a step replaced the install's files) would be new code next to old.
      const table = readFileSync(path.join(ROOT, "lib/cli/commands/index.js"), "utf8");
      const fileOf = Object.fromEntries([...table.matchAll(/^\s*"?([a-z-]+)"?: \(\) => import\("\.\/([a-z-]+\.js)"\)/gm)].map((m) => [m[1], `lib/cli/commands/${m[2]}`]));
      assert.deepEqual(Object.keys(fileOf), Object.keys(COMMAND_MODULES));
      const loaded = new Set();
      for (const [name, rel] of Object.entries(fileOf)) if (!NOT_IN_BATCH.has(name)) loadedWith(rel, loaded);
      // batch.js is not in the loop above (NOT_IN_BATCH) but a batch process always loads it, and run-command.js with it.
      loadedWith("lib/cli/commands/batch.js", loaded);
      assert.ok(loaded.has("lib/backend/index.js") && loaded.has("lib/cli/run-command.js"));
      // What preloadCommands loads itself, each by a path written out: the command modules, the thread store, every
      // backend (lib/backend/builtins.js loads each on first use; loadBackends, all of them) and the supervisor. Those
      // bring their own imports, which are held to the same rule.
      const PRELOADED = new Set(["lib/cli/commands/index.js", "lib/cli/run-command.js", "lib/backend/builtins.js"]);
      const own = loadsIn(readFileSync(path.join(ROOT, "lib/cli/run-command.js"), "utf8"), "lib/cli/run-command.js");
      for (const rel of ["lib/state/thread-store-migrate.js", "lib/backend/index.js", "lib/watcher/supervisor.js"]) {
        assert.ok(own.includes(rel), rel);
        loadedWith(rel, loaded);
      }
      const backends = loadsIn(readFileSync(path.join(ROOT, "lib/backend/builtins.js"), "utf8"), "lib/backend/builtins.js");
      for (const name of ["t3", "claude", "codex"]) {
        assert.ok(backends.includes(`lib/backend/${name}/backend.js`), name);
        loadedWith(`lib/backend/${name}/backend.js`, loaded);
      }
      const late = [...loaded].flatMap((rel) => {
        const src = readFileSync(path.join(ROOT, rel), "utf8");
        const code = withoutComments(src);
        // A load the scan can't follow: import() of anything but a path written out, or a require.
        const unseen = (code.match(/\bimport\s*\(/g) ?? []).length - (code.match(/\bimport\s*\(\s*(["'`])[^"'`$]+\1\s*\)/g) ?? []).length;
        const found = unseen || /\bcreateRequire\b|\brequire\s*\(/.test(code) ? [`${rel} loads a module the check can't follow`] : [];
        if (PRELOADED.has(rel)) return found;
        const before = new Set(loadsIn(src, rel, { dynamic: false }));
        return [...found, ...loadsIn(src, rel).filter((from) => !before.has(from)).map((from) => `${rel} loads ${from} when it runs`)];
      });
      assert.deepEqual(late, []);
    });

    it("watch --status and --stop load the supervisor, not the watcher itself", () => {
      const loaded = loadedWith("lib/cli/commands/watch.js");
      assert.ok(loaded.has("lib/watcher/supervisor.js"));
      assert.ok(!loaded.has("lib/watcher/runtime.js"));
      assert.deepEqual([...loaded].filter((rel) => rel.startsWith("lib/backend/") && rel !== "lib/backend/default.js"), []);
    });
  });

  it("each command reaches its own handler and fails there with one JSON object", async () => {
    const results = await Promise.all(Object.entries(USAGE_ERRORS).map(async ([cmd, error]) => [cmd, error, await cli([cmd])]));
    for (const [cmd, error, r] of results) {
      assert.equal(r.code, 1, cmd);
      assert.equal(r.json.ok, false, cmd);
      assert.ok(r.json.error.startsWith(error), `${cmd}: ${r.json.error}`);
    }
  });

  it("--bot takes an agent ID: an old bot name fails with bot-id-invalid and how to migrate, before the command runs", async () => {
    for (const args of [["launch", "--bot", "CoreBot"], ["read", "th_1", "--bot", "CoreBot"], ["notify", "set", "--bot", "CoreBot"]]) {
      const r = await cli(args);
      assert.equal(r.code, 1, args.join(" "));
      assert.equal(r.json.code, "bot-id-invalid");
      assert.match(r.json.hint, /bot migrate --name <old name> --id <agent id>/);
    }
    const named = await cli(["threads", "--bot-name", "CoreBot"]);
    assert.match(named.json.error, /--bot-name needs --bot <id>/);
  });

  it("a command that succeeds prints its result once", async () => {
    const r = await cli(["watch", "--status"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.running, false);
  });

  it("an unknown command (even an Object property name) fails with a short pointer to the help, not the whole help", async () => {
    for (const cmd of ["bogus", "constructor", "toString"]) {
      const r = await cli([cmd]);
      assert.equal(r.code, 1, cmd);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.error, `Unknown command "${cmd}"`);
      assert.match(r.json.hint, /help <command>/);
      assert.equal(Object.hasOwn(r.json, "help"), false);
    }
  });

  it("help <command> and --help <command> print that command's help alone, as plain text", async () => {
    for (const args of [["help", "send"], ["--help", "send"], ["send", "--help"]]) {
      const r = await cliText(args);
      assert.equal(r.code, 0, args.join(" "));
      assert.match(r.stdout, /^send --bot <id> --thread <id>/, args.join(" "));
      assert.match(r.stdout, /no unsettle first/);
      assert.doesNotMatch(r.stdout, /launch --bot|^\{/m, "only that command, not JSON");
    }
    const several = await cliText(["help", "notify"]);
    assert.match(several.stdout, /^notify set /);
    assert.match(several.stdout, /\nnotify wake /);
    const unknown = await cli(["help", "bogus"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.json.error, /No help for "bogus"/);
  });

  it("help <command> loads only that command's module, and reads the same as its part of the whole help", async () => {
    for (const name of Object.keys(COMMAND_MODULES)) {
      const loaded = [];
      const modules = Object.fromEntries(Object.entries(COMMAND_MODULES).map(([n, load]) => [n, () => (loaded.push(n), load())]));
      assert.equal(await ownCommandHelp(name, modules), commandHelpFor(name), name);
      assert.deepEqual(loaded, [name]);
    }
    // Not a command, or a module that can't answer: null, and the whole help is read instead (bin/).
    assert.equal(await ownCommandHelp("bogus"), null);
    assert.equal(await ownCommandHelp("constructor"), null);
    assert.equal(await ownCommandHelp("send", { send: () => Promise.reject(new Error("boom")) }), null);
    assert.equal(await ownCommandHelp("send", { send: async () => ({ run() {} }) }), null);
    // The CLI's own path: help-entry.js and help.js (which loads every command) are loaded only for help, the second
    // only when the first can't answer.
    const bin = readFileSync(BIN, "utf8");
    assert.ok(loadsIn(bin, "bin/grokbot-dispatcher.mjs").includes("lib/cli/help-entry.js"));
    assert.deepEqual(loadsIn(bin, "bin/grokbot-dispatcher.mjs", { dynamic: false }).filter((rel) => rel.startsWith("lib/cli/help")), []);
    assert.deepEqual(loadsIn(readFileSync(path.join(path.dirname(BIN), "..", "lib/cli/help-entry.js"), "utf8"), "lib/cli/help-entry.js"), ["lib/cli/commands/index.js"]);
  });

  it("no arguments prints the help", async () => {
    const r = await cli([]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.json, { ok: true, help: commandHelp() });
  });
});
