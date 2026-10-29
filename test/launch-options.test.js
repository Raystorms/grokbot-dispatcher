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
import { readThreadLog } from "../lib/state/thread-log.js";
import { readSentLog } from "../lib/state/sent-log.js";
import { cliEnv, withHome } from "./cli-env.js";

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

  it("t3 refuses a launch without --project or --instance with the usage error it always gave", async () => {
    const expected = "launch requires --bot --project --instance --model --title";
    for (const args of [
      ["launch", "--bot", "CoreBot", "--model", "gpt", "--title", "Fix", "--prompt", "hi"],
      ["launch", "--bot", "CoreBot", "--project", "proj_1", "--model", "gpt", "--title", "Fix", "--prompt", "hi"],
      ["launch", "--bot", "CoreBot", "--instance", "codex", "--model", "gpt", "--title", "Fix", "--prompt", "hi"],
      ["launch", "--bot", "CoreBot", "--project", "proj_1", "--instance", "codex", "--model", "gpt", "--title", "  ", "--prompt", "hi"],
    ]) {
      const out = await cli(args);
      assert.equal(out.code, 1, args.join(" "));
      assert.deepEqual(out.json, { ok: false, error: expected }, args.join(" "));
    }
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
      const out = await withHome(home, () => {
        process.env[BACKEND_ENV] = "plain";
        return launch({ values: { bot: "CoreBot", model: "m1", title: "Fix the build", prompt: "Fix it." }, flags: {}, lists: {} });
      });
      assert.equal(out.ok, true);
      assert.equal(out.threadId, "th_1");
      const [validate, launched] = calls;
      assert.deepEqual(validate, ["validate", { instanceId: undefined, model: "m1", effort: undefined }]);
      assert.equal(launched[0], "launch");
      assert.equal(launched[1].project, undefined, "no project asked for");
      assert.equal(launched[1].prompt, "Fix it.");
      const logged = await withHome(home, () => ({ threads: readThreadLog("CoreBot"), sent: readSentLog("CoreBot") }));
      assert.deepEqual(logged.threads.map((t) => t.threadId), ["th_1"]);
      assert.equal(logged.threads[0].instanceId, undefined);
      assert.ok(JSON.stringify(logged.sent).includes("msg_1"), "its first message is the bot's");
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
