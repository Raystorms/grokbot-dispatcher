import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { captureFailures } from "../lib/cli/output.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { run as projectCommand } from "../lib/cli/commands/project.js";
import { projectDefaultInstance, projectDefaultInstances, readSettings, setProjectDefaultInstance } from "../lib/state/settings.js";
import { setBotName } from "../lib/state/bots.js";
import { botThreads, upsertThread } from "../lib/state/thread-store.js";
import { cliEnv, withHome } from "./cli-env.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "grokbot-dispatcher.mjs");

const PROJECTS = [
  { id: "proj_1", title: "Alpha", workspaceRoot: "/Users/me/alpha" },
  { id: "proj_2", title: "Beta", workspaceRoot: "/Users/me/beta" },
];

/** A T3-shaped backend: needs --project and --instance, lists PROJECTS, and records what it was asked. */
function fakeT3(calls) {
  let n = 0;
  return {
    name: "fakeprojects",
    connect: async () => (calls.push(["connect"]), {}),
    projects: { list: async () => (calls.push(["projects.list"]), PROJECTS), add: async () => ({}) },
    turns: {
      launchOptions: () => ({ required: ["project", "instance"] }),
      launch: async (_session, spec) => {
        calls.push(["launch", spec]);
        n += 1;
        const project = PROJECTS.find((p) => p.id === spec.project || p.title === spec.project) ?? PROJECTS[0];
        return { threadId: `th_${n}`, resumed: false, attachments: [], projectId: project.id, workspaceStrategy: null, branch: null, messageId: `msg_${n}` };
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
}

/** Run `fn(calls)` with the fake backend selected, in a fresh home with the bot named. */
async function withFake(fn) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-default-instance-"));
  const calls = [];
  const unregister = registerBackend(fakeT3(calls));
  try {
    return await withHome(home, async () => {
      process.env[BACKEND_ENV] = "fakeprojects";
      setBotName(BOT_ID, "CoreBot");
      // `fail` throws (a CommandFailure) instead of exiting the test run.
      return captureFailures(() => fn(calls));
    });
  } finally {
    unregister();
    rmSync(home, { recursive: true, force: true });
  }
}

const launchValues = (extra = {}) => ({ bot: BOT_ID, project: "proj_1", model: "m1", title: "Fix the build", prompt: "Fix it.", ...extra });
const doLaunch = (extra) => launch({ values: launchValues(extra), flags: {}, lists: {} });
const validated = (calls) => calls.find((c) => c[0] === "validate")[1].instanceId;
const argv = (values, flags = {}) => ({ positional: ["project", "instance"], values, flags, lists: {} });

describe("a project's default instance (settings)", () => {
  it("is set, read back, listed and cleared", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-default-instance-settings-"));
    try {
      await withHome(home, () => {
        assert.equal(projectDefaultInstance("proj_1"), null);
        assert.deepEqual(projectDefaultInstances(), {});
        assert.equal(setProjectDefaultInstance("proj_1", "codex"), "codex");
        assert.equal(setProjectDefaultInstance("proj_2", "claudeAgent"), "claudeAgent");
        assert.equal(setProjectDefaultInstance("proj_1", "codex_2"), "codex_2");
        assert.equal(projectDefaultInstance("proj_1"), "codex_2");
        assert.deepEqual(projectDefaultInstances(), { proj_1: "codex_2", proj_2: "claudeAgent" });
        assert.equal(setProjectDefaultInstance("proj_1", null), null);
        assert.equal(projectDefaultInstance("proj_1"), null);
        assert.equal(setProjectDefaultInstance("proj_2", null), null);
        // Nothing is left behind once the last default is cleared.
        assert.equal("defaultInstances" in readSettings(), false);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the rest of settings.json and refuses ids and instances that can't be real", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-default-instance-settings-"));
    try {
      await withHome(home, () => {
        setProjectDefaultInstance("proj_1", "codex");
        assert.throws(() => setProjectDefaultInstance("proj_1", "two words"), /provider instance id/);
        assert.throws(() => setProjectDefaultInstance("", "codex"), /Not a project id/);
        assert.throws(() => setProjectDefaultInstance("__proto__", "codex"), /Not a project id/);
        assert.equal(projectDefaultInstance("proj_1"), "codex", "a refused change leaves the default as it was");
        assert.equal(projectDefaultInstance("toString"), null, "only own entries count");
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("launch without --instance", () => {
  it("uses the project's default, reports it, and records it on the thread", () =>
    withFake(async (calls) => {
      setProjectDefaultInstance("proj_1", "codex");
      const out = await doLaunch();
      assert.equal(out.ok, true);
      assert.equal(validated(calls), "codex");
      assert.equal(out.instance, "codex");
      assert.equal(out.instanceFrom, "default");
      assert.equal(botThreads(BOT_ID)[0].instanceId, "codex");
      assert.equal(calls.some((c) => c[0] === "projects.list"), false, "a project id needs no lookup");
    }));

  it("an explicit --instance always wins, and the output does not call it a default", () =>
    withFake(async (calls) => {
      setProjectDefaultInstance("proj_1", "codex");
      const out = await doLaunch({ instance: "claudeAgent" });
      assert.equal(validated(calls), "claudeAgent");
      assert.equal(out.instance, undefined);
      assert.equal(out.instanceFrom, undefined);
      assert.equal(botThreads(BOT_ID)[0].instanceId, "claudeAgent");
    }));

  it("finds the project by its title or folder, and a default set for it", () =>
    withFake(async (calls) => {
      setProjectDefaultInstance("proj_2", "codex");
      // The folder's tail names it too, as T3's own project lookup takes it.
      for (const project of ["Beta", "beta", "/Users/me/beta/", "me/beta"]) {
        calls.length = 0;
        const out = await doLaunch({ project });
        assert.equal(out.instanceFrom, "default", project);
        assert.equal(validated(calls), "codex", project);
      }
    }));

  it("without a default, takes the instance of the bot's most recent thread in that project", () =>
    withFake(async (calls) => {
      upsertThread({ bot: BOT_ID, threadId: "old", backend: "fakeprojects", projectId: "proj_1", instanceId: "claudeAgent", title: "old", createdAt: "2026-01-01T00:00:00.000Z" });
      upsertThread({ bot: BOT_ID, threadId: "new", backend: "fakeprojects", projectId: "proj_1", instanceId: "codex", title: "new", createdAt: "2026-02-01T00:00:00.000Z" });
      // Other projects, other bots and other backends say nothing about proj_1.
      upsertThread({ bot: BOT_ID, threadId: "elsewhere", backend: "fakeprojects", projectId: "proj_2", instanceId: "other", title: "e", createdAt: "2026-03-01T00:00:00.000Z" });
      upsertThread({ bot: OTHER_BOT_ID, threadId: "theirs", backend: "fakeprojects", projectId: "proj_1", instanceId: "theirs", title: "t", createdAt: "2026-03-01T00:00:00.000Z" });
      upsertThread({ bot: BOT_ID, threadId: "abroad", backend: "t3", projectId: "proj_1", instanceId: "abroad", title: "a", createdAt: "2026-03-01T00:00:00.000Z" });
      const out = await doLaunch();
      assert.equal(validated(calls), "codex");
      assert.equal(out.instanceFrom, "recent");
      assert.equal(out.instance, "codex");
    }));

  it("the project's default beats a recent thread", () =>
    withFake(async (calls) => {
      upsertThread({ bot: BOT_ID, threadId: "recent", backend: "fakeprojects", projectId: "proj_1", instanceId: "claudeAgent", title: "r", createdAt: "2026-02-01T00:00:00.000Z" });
      setProjectDefaultInstance("proj_1", "codex");
      const out = await doLaunch();
      assert.equal(validated(calls), "codex");
      assert.equal(out.instanceFrom, "default");
    }));

  it("a launch with no explicit instance becomes the recent one for the next launch", () =>
    withFake(async (calls) => {
      await doLaunch({ instance: "codex" });
      calls.length = 0;
      const out = await doLaunch();
      assert.equal(validated(calls), "codex");
      assert.equal(out.instanceFrom, "recent");
    }));

  it("with nothing known, fails with the usage error and says how to set the default", () =>
    withFake(async (calls) => {
      upsertThread({ bot: BOT_ID, threadId: "none", backend: "fakeprojects", projectId: "proj_1", title: "no instance recorded", createdAt: "2026-02-01T00:00:00.000Z" });
      await assert.rejects(doLaunch(), (e) => {
        assert.match(e.message, /^launch requires --bot --project --instance --model --title \(/);
        assert.match(e.message, /project instance --bot <id> --project <id\|title\|path> --instance <id>/);
        return true;
      });
      assert.equal(calls.some((c) => c[0] === "launch"), false, "nothing launched");
    }));

  it("an unknown project is the same error, not a guess", () =>
    withFake(async () => {
      await assert.rejects(doLaunch({ project: "Gamma" }), /launch requires --bot --project --instance --model --title \(.*project instance/);
    }));

  it("any other missing option is the usage error as before, with no lookup", () =>
    withFake(async (calls) => {
      setProjectDefaultInstance("proj_1", "codex");
      await assert.rejects(doLaunch({ model: undefined, instance: "codex" }), (e) => e.message === "launch requires --bot --project --instance --model --title");
      await assert.rejects(launch({ values: launchValues({ project: undefined }), flags: {}, lists: {} }), /launch requires --bot --project --instance --model --title/);
      assert.equal(calls.length, 0);
    }));

  it("a --key retry replays the first launch even when the project's default moved since", () =>
    withFake(async (calls) => {
      setProjectDefaultInstance("proj_1", "codex");
      const first = await doLaunch({ key: "k2" });
      setProjectDefaultInstance("proj_1", "claudeAgent");
      const again = await doLaunch({ key: "k2" });
      assert.equal(again.replayed, true);
      assert.equal(again.threadId, first.threadId);
      assert.equal(calls.filter((c) => c[0] === "launch").length, 1);
    }));

  it("a --key retry replays the first launch without asking for the instance again", () =>
    withFake(async (calls) => {
      setProjectDefaultInstance("proj_1", "codex");
      const first = await doLaunch({ key: "k1" });
      const again = await doLaunch({ key: "k1" });
      assert.equal(again.replayed, true);
      assert.equal(again.threadId, first.threadId);
      assert.equal(calls.filter((c) => c[0] === "launch").length, 1);
    }));
});

describe("project instance", () => {
  it("sets, shows and clears a project's default, naming the project by id, title or folder", () =>
    withFake(async () => {
      const set = await projectCommand(argv({ bot: BOT_ID, project: "Alpha", instance: "codex" }));
      assert.deepEqual(set, { ok: true, projectId: "proj_1", projectTitle: "Alpha", instance: "codex" });
      assert.deepEqual(await projectCommand(argv({ bot: BOT_ID, project: "proj_1" })), { ok: true, projectId: "proj_1", projectTitle: "Alpha", instance: "codex" });
      await projectCommand(argv({ bot: BOT_ID, project: "/Users/me/beta", instance: "claudeAgent" }));
      assert.deepEqual(await projectCommand(argv({})), { ok: true, defaults: { proj_1: "codex", proj_2: "claudeAgent" } });
      const off = await projectCommand(argv({ bot: BOT_ID, project: "proj_1" }, { off: true }));
      assert.equal(off.instance, null);
      assert.deepEqual(await projectCommand(argv({})), { ok: true, defaults: { proj_2: "claudeAgent" } });
    }));

  it("refuses what it can't act on", () =>
    withFake(async () => {
      await assert.rejects(projectCommand(argv({ bot: BOT_ID, project: "Gamma", instance: "codex" })), /no project "Gamma"/);
      await assert.rejects(projectCommand(argv({ bot: BOT_ID, project: "Alpha", instance: "codex" }, { off: true })), /only one of --instance or --off/);
      await assert.rejects(projectCommand(argv({ project: "Alpha", instance: "codex" })), /requires --bot/);
      await assert.rejects(projectCommand(argv({ instance: "codex" })), /requires --project/);
      await assert.rejects(projectCommand(argv({ bot: BOT_ID, project: "Alpha", instance: "two words" })), /provider instance id/);
      assert.deepEqual(projectDefaultInstances(), {});
    }));
});

describe("project instance, from the command line", () => {
  const run = (args) =>
    new Promise((resolve) => {
      const home = mkdtempSync(path.join(tmpdir(), "gd-default-instance-cli-"));
      execFile(process.execPath, [BIN, ...args], { env: cliEnv(home), encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
        rmSync(home, { recursive: true, force: true });
        resolve({ code: error ? error.code : 0, json: JSON.parse(stdout) });
      });
    });

  it("shows no defaults in a fresh install, with no T3 needed", async () => {
    assert.deepEqual(await run(["project", "instance"]), { code: 0, json: { ok: true, defaults: {} } });
  });

  it("refuses a set or clear that names no project, and a project with no bot", async () => {
    const noProject = await run(["project", "instance", "--instance", "codex"]);
    assert.equal(noProject.code, 1);
    assert.match(noProject.json.error, /requires --project/);
    const noBot = await run(["project", "instance", "--project", "proj_1"]);
    assert.equal(noBot.code, 1);
    assert.match(noBot.json.error, /requires --bot/);
  });
});
