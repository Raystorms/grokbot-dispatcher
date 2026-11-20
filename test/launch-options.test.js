import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { t3Backend } from "../lib/backend/t3/backend.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { readSentLog } from "../lib/state/sent-log.js";
import { cliEnv, withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";
import { setBotName } from "../lib/state/bots.js";
import { botThreads } from "../lib/state/thread-store.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "grokbot-dispatcher.mjs");

/** Run the CLI in an empty home (no T3, no watcher); stdout's one JSON object and the exit code. */
function cli(args) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-launch-opts-"));
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: cliEnv(home), encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
      rmSync(home, { recursive: true, force: true });
      resolve({ code: error ? error.code : 0, json: JSON.parse(stdout) });
    });
  });
}

describe("launch options: what the backend needs", () => {
  it("t3 needs a project and a provider instance", () => {
    assert.deepEqual(t3Backend.turns.launchOptions(), { required: ["project", "instance"] });
  });

  it("t3 refuses a launch without --project or --instance, naming the options and how to set a default instance", async () => {
    const expected = "launch requires --bot --project --instance --model --title";
    for (const args of [
      ["launch", "--bot", BOT_ID, "--model", "gpt", "--title", "Fix", "--prompt", "hi"],
      ["launch", "--bot", BOT_ID, "--instance", "codex", "--model", "gpt", "--title", "Fix", "--prompt", "hi"],
      // The instance left out, the project known only by id: no default or earlier thread, so it is asked for.
      ["launch", "--bot", BOT_ID, "--project", "proj_1", "--model", "gpt", "--title", "Fix", "--prompt", "hi"],
    ]) {
      const out = await cli(args);
      assert.equal(out.code, 1, args.join(" "));
      assert.equal(out.json.ok, false, args.join(" "));
      // Only a missing --instance gets the hint.
      const hint = args.includes("--instance") ? "" : " (`project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out)";
      assert.equal(out.json.error, expected + hint, args.join(" "));
    }
    // Without a title, the usage error is the old one: nothing about the instance is looked up.
    const noTitle = await cli(["launch", "--bot", BOT_ID, "--project", "proj_1", "--instance", "codex", "--model", "gpt", "--title", "  ", "--prompt", "hi"]);
    assert.deepEqual(noTitle.json, { ok: false, error: expected });
  });

  it("a backend that needs neither launches with only --bot --model --title, and the thread is tracked", async () => {
    const calls = [];
    const plain = {
      name: "plain",
      connect: async () => ({}),
      turns: {
        launchOptions: () => ({ required: [] }),
        launch: async (_session, spec) => {
          calls.push(["launch", spec]);
          return { threadId: "th_1", resumed: false, attachments: [], projectId: null, workspaceStrategy: null, branch: null, messageId: "msg_1" };
        },
        send: async () => ({}),
        landing: async () => ({}),
        wait: async () => ({}),
      },
      models: {
        validate: (_session, args) => (calls.push(["validate", args]), { modelSelection: { model: args.model }, warnings: [] }),
        instanceOf: async () => null,
        set: async () => ({}),
      },
    };
    const home = mkdtempSync(path.join(tmpdir(), "gd-launch-plain-"));
    const unregister = registerBackend(plain);
    try {
      const values = { bot: BOT_ID, model: "m1", title: "Fix the build", prompt: "Fix it." };
      // A bot with no display name kept yet can't start a thread: it would be titled with a bare ID.
      await withHome(home, async () => {
        process.env[BACKEND_ENV] = "plain";
        await assert.rejects(launch({ values, flags: {}, lists: {} }), (e) => e.code === "bot-name-missing" && /--bot-name/.test(e.message));
      });
      assert.equal(calls.some((c) => c[0] === "launch"), false, "nothing launched without a name");
      calls.length = 0;
      const out = await withHome(home, () => {
        process.env[BACKEND_ENV] = "plain";
        setBotName(BOT_ID, "CoreBot");
        return launch({ values, flags: {}, lists: {} });
      });
      assert.equal(out.ok, true);
      assert.equal(out.threadId, "th_1");
      const [validate, launched] = calls;
      assert.deepEqual(validate, ["validate", { instanceId: undefined, model: "m1", effort: undefined }]);
      assert.equal(launched[0], "launch");
      assert.equal(launched[1].project, undefined, "no project asked for");
      assert.equal(launched[1].prompt, "Fix it.");
      // The title starts with the bot's display name, never its ID.
      assert.equal(launched[1].title, "CoreBot · Fix the build");
      const logged = await withHome(home, () => ({ threads: botThreads(BOT_ID), sent: readSentLog(BOT_ID) }));
      assert.deepEqual(logged.threads.map((t) => t.threadId), ["th_1"]);
      assert.equal(logged.threads[0].instanceId, undefined);
      assert.ok(JSON.stringify(logged.sent).includes("msg_1"), "its first message is the bot's");
      // No --runtime: the backend's default (null to it); this one has none, so the thread runs as today, in auto.
      assert.equal(launched[1].runtimeMode, null);
      assert.deepEqual([out.runtimeMode, out.runtimeFrom], ["auto", "default"]);
      for (const [extra, flags, want] of [
        [{ runtime: "approval-required" }, {}, "approval-required"],
        [{ runtime: "full-access" }, { "allow-full-access": true }, "full-access"],
      ]) {
        calls.length = 0;
        const again = await withHome(home, () => {
          process.env[BACKEND_ENV] = "plain";
          return launch({ values: { ...values, ...extra }, flags, lists: {} });
        });
        assert.equal(calls.find((c) => c[0] === "launch")[1].runtimeMode, want, JSON.stringify([extra, flags]));
        assert.deepEqual([again.runtimeMode, again.runtimeFrom], [want, "flag"]);
      }
      // Explicit full access still needs --allow-full-access.
      await assert.rejects(
        withHome(home, () => {
          process.env[BACKEND_ENV] = "plain";
          return launch({ values: { ...values, runtime: "full-access" }, flags: {}, lists: {} });
        }),
        /without --allow-full-access/,
      );
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
