import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DISABLED_FOR_PROJECT, DISABLED_IN_T3, NOT_IN_T3, disabledReason, readDisabledInstances } from "../lib/backend/t3/instance-access.js";
import { BACKEND_ENV, openWorker, registerBackend } from "../lib/backend/index.js";
import { pickReviewer, resolveAutoPick } from "../lib/usage/pick.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { run as pickCmd } from "../lib/cli/commands/pick.js";
import { setBotName } from "../lib/state/bots.js";
import { withHome } from "./cli-env.js";
import { BOT_ID, PROJECT_UUID, THREAD_ID } from "./fixtures.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const isoIn = (ms) => new Date(NOW + ms).toISOString();
const OTHER_PROJECT = "proj_2";

const win = (id, left, resetsAt, kind) => ({ id, label: id, kind, usedPercent: 100 - left, remainingPercent: left, resetsAt });

/** A Claude account with `weeklyLeft` on its weekly window, half way through the week, and plenty of session left. */
function claude(instanceId, weeklyLeft) {
  return {
    instanceId,
    driver: "claudeAgent",
    authStatus: "authenticated",
    limitsAvailable: true,
    limitsNotice: null,
    windows: [win("five_hour", 80, isoIn(2 * HOUR_MS), "session"), win("seven_day", weeklyLeft, isoIn(3.5 * DAY_MS), "weekly")],
  };
}

/** Two Claude sign-ins, the second (claudeAgent_work) with far more weekly slack: the one a pick takes when it can. */
const ACCOUNTS = [claude("claudeAgent", 50), claude("claudeAgent_work", 90)];
const readUsage = async () => ({ accounts: ACCOUNTS });
const readLoad = async () => ({});

/** T3's `server.getConfig`: claudeAgent_work turned off for PROJECT_UUID only, codex off everywhere. */
const CONFIG = {
  settings: {
    providerInstances: { claudeAgent: { driver: "claudeAgent" }, claudeAgent_work: { driver: "claudeAgent" }, codex: { driver: "codex", enabled: false } },
    projectSettingsOverrides: { [PROJECT_UUID]: { providerInstances: { claudeAgent_work: { enabled: false } } } },
  },
  providers: [
    { instanceId: "claudeAgent", enabled: true },
    { instanceId: "claudeAgent_work", enabled: true },
    { instanceId: "codex", enabled: false },
    { instanceId: "opencode", enabled: false },
  ],
};
/** T3's shell: PROJECT_UUID ("App") with THREAD_ID in it, and OTHER_PROJECT. */
const SHELL = {
  projects: [
    { id: PROJECT_UUID, title: "App", workspaceRoot: "C:\\Users\\me\\app" },
    { id: OTHER_PROJECT, title: "Other", workspaceRoot: "C:\\Users\\me\\other" },
  ],
  threads: [{ id: THREAD_ID, projectId: PROJECT_UUID }] };

/** The T3 backend's `instances.disabled` over CONFIG and SHELL, recording what each pick asked. */
function instancesGroup(asked, config = CONFIG) {
  return {
    disabled: async (...args) => {
      const access = args.at(-1);
      asked.push(access);
      return readDisabledInstances("tok", access, { getConfig: async () => config, getShell: async () => SHELL });
    },
  };
}

/** A worker with usage and `instances` only (as resolveAutoPick and pickReviewer reach them). */
const pickWorker = (asked, config) => ({ backend: "t3", supports: (g) => g === "instances", instances: instancesGroup(asked, config) });

describe("instances T3 won't start a thread on (lib/backend/t3/instance-access.js)", () => {
  it("follows T3's rule: the project's switch wins, else the machine-wide one, else off unless a built-in instance", () => {
    assert.equal(disabledReason(CONFIG, null, "claudeAgent_work"), null);
    assert.equal(disabledReason(CONFIG, PROJECT_UUID, "claudeAgent_work"), DISABLED_FOR_PROJECT);
    assert.equal(disabledReason(CONFIG, OTHER_PROJECT, "claudeAgent_work"), null, "off in one project only");
    assert.equal(disabledReason(CONFIG, null, "codex"), DISABLED_IN_T3);
    assert.equal(disabledReason(CONFIG, OTHER_PROJECT, "claudeAgent"), null);
    // Listed by T3 but in none of its settings (a driver nobody turned on), and not known to T3 at all.
    assert.equal(disabledReason(CONFIG, null, "opencode"), DISABLED_IN_T3);
    assert.equal(disabledReason(CONFIG, null, "claudeAgent_old"), NOT_IN_T3);
    // A project turning on an instance that is off everywhere else.
    const on = { ...CONFIG, settings: { ...CONFIG.settings, projectSettingsOverrides: { [OTHER_PROJECT]: { providerInstances: { codex: { enabled: true } } } } } };
    assert.equal(disabledReason(on, OTHER_PROJECT, "codex"), null);
    // Off in the settings with no provider list (an older T3): still off. Built-ins need no settings entry.
    assert.equal(disabledReason({ settings: { providerInstances: { codex: { enabled: false } } } }, null, "codex"), DISABLED_IN_T3);
    assert.equal(disabledReason({ settings: { providerInstances: {} } }, null, "claudeAgent"), null);
    // No settings to go by: nothing is taken as off.
    assert.equal(disabledReason({}, PROJECT_UUID, "claudeAgent_work"), null);
  });

  it("finds the project by id, title or folder, or by the calling thread, reading the shell only when it must", async () => {
    let shellReads = 0;
    const deps = (config = CONFIG) => ({ getConfig: async () => config, getShell: async () => (shellReads++, SHELL) });
    const instances = ["claudeAgent", "claudeAgent_work", "codex"];
    const inProject = { claudeAgent_work: DISABLED_FOR_PROJECT, codex: DISABLED_IN_T3 };
    assert.deepEqual(await readDisabledInstances("tok", { instances }, deps()), { codex: DISABLED_IN_T3 });
    assert.deepEqual(await readDisabledInstances("tok", { project: PROJECT_UUID, instances }, deps()), inProject);
    assert.equal(shellReads, 0, "no project asked about, or one given by its id: no shell");
    assert.deepEqual(await readDisabledInstances("tok", { project: "App", instances }, deps()), inProject);
    assert.deepEqual(await readDisabledInstances("tok", { project: "C:\\Users\\me\\app", instances }, deps()), inProject);
    assert.deepEqual(await readDisabledInstances("tok", { threadId: THREAD_ID, instances }, deps()), inProject);
    assert.deepEqual(await readDisabledInstances("tok", { project: OTHER_PROJECT, threadId: THREAD_ID, instances }, deps()), { codex: DISABLED_IN_T3 }, "--project wins");
    assert.equal(shellReads, 4);
    shellReads = 0;
    // A project T3 doesn't have, or a shell that can't be read: what is off everywhere still counts.
    assert.deepEqual(await readDisabledInstances("tok", { project: "Nope", instances }, deps()), { codex: DISABLED_IN_T3 });
    const shellDown = { getConfig: async () => CONFIG, getShell: async () => Promise.reject(new Error("down")) };
    assert.deepEqual(await readDisabledInstances("tok", { threadId: THREAD_ID, instances }, shellDown), { codex: DISABLED_IN_T3 });
    // A project's switch counts even when T3's settings list no instances at all.
    const sparse = { settings: { projectSettingsOverrides: CONFIG.settings.projectSettingsOverrides } };
    assert.deepEqual(await readDisabledInstances("tok", { project: PROJECT_UUID, instances }, deps(sparse)), { claudeAgent_work: DISABLED_FOR_PROJECT });
    // No project switches anything: the shell is never needed.
    const noSwitches = { ...CONFIG, settings: { ...CONFIG.settings, projectSettingsOverrides: {} } };
    shellReads = 0;
    assert.deepEqual(await readDisabledInstances("tok", { project: "App", instances }, deps(noSwitches)), { codex: DISABLED_IN_T3 });
    assert.equal(shellReads, 0);
  });
});

describe("a pick skips instances the backend won't start a thread on", () => {
  it("takes the next candidate when the best is off everywhere or in the target project, and lists it under dropped", async () => {
    const asked = [];
    const worker = pickWorker(asked);
    const base = { difficulty: 4, now: () => NOW, readUsage, readLoad };
    const anywhere = await resolveAutoPick(worker, base);
    assert.equal(anywhere.instance, "claudeAgent_work", "nothing off here: the most slack wins");
    assert.deepEqual(asked[0].instances.filter(Boolean), ["claudeAgent", "claudeAgent_work"]);

    const inProject = await resolveAutoPick(worker, { ...base, project: PROJECT_UUID });
    assert.equal(inProject.instance, "claudeAgent");
    assert.deepEqual(inProject.dropped.find((d) => d.instance === "claudeAgent_work"), { instance: "claudeAgent_work", model: "opus", effort: "high", reason: DISABLED_FOR_PROJECT });

    const elsewhere = await resolveAutoPick(worker, { ...base, project: OTHER_PROJECT });
    assert.equal(elsewhere.instance, "claudeAgent_work", "still used where it is on");

    const providers = CONFIG.providers.map((p) => (p.instanceId === "claudeAgent_work" ? { ...p, enabled: false } : p));
    const offEverywhere = { ...CONFIG, providers };
    const off = await resolveAutoPick(pickWorker([], offEverywhere), { ...base, project: OTHER_PROJECT });
    assert.equal(off.instance, "claudeAgent");
    assert.equal(off.dropped.find((d) => d.instance === "claudeAgent_work").reason, DISABLED_IN_T3);

    // --explain shows the account as unusable, with why.
    const explained = await resolveAutoPick(worker, { ...base, project: PROJECT_UUID, explain: true });
    const work = explained.explain.accounts.find((a) => a.instance === "claudeAgent_work");
    assert.equal(work.usable, false);
    assert.equal(work.reason, DISABLED_FOR_PROJECT);
  });

  it("refuses an --instance that is off rather than swapping it, and goes ahead as before when the backend can't say", async () => {
    await assert.rejects(
      resolveAutoPick(pickWorker([]), { difficulty: 4, instance: "claudeAgent_work", project: PROJECT_UUID, now: () => NOW, readUsage, readLoad }),
      (e) => e.code === "no-eligible-candidate" && e.message.includes(DISABLED_FOR_PROJECT),
    );
    const failing = { backend: "t3", supports: (g) => g === "instances", instances: { disabled: async () => Promise.reject(new Error("down")) } };
    assert.equal((await resolveAutoPick(failing, { difficulty: 4, project: PROJECT_UUID, now: () => NOW, readUsage, readLoad })).instance, "claudeAgent_work");
    const without = { backend: "codex", supports: () => false };
    assert.equal((await resolveAutoPick(without, { difficulty: 4, project: PROJECT_UUID, now: () => NOW, readUsage, readLoad })).instance, "claudeAgent_work");
  });

  it("pick --role review and the launch's reviewer skip them too", async () => {
    const asked = [];
    const worker = pickWorker(asked);
    const review = await resolveAutoPick(worker, { role: "review", force: true, project: PROJECT_UUID, now: () => NOW, readUsage, readLoad });
    assert.equal(review.instance, "claudeAgent");
    assert.ok(review.dropped.some((d) => d.instance === "claudeAgent_work" && d.reason === DISABLED_FOR_PROJECT));
    const reviewer = await pickReviewer(worker, { project: PROJECT_UUID, now: () => NOW, readUsage, readLoad });
    assert.equal(reviewer.instance, "claudeAgent");
    assert.equal(asked.at(-1).project, PROJECT_UUID);
  });
});

/** A backend that runs on ACCOUNTS and turns instances off as CONFIG says, recording each ask. */
function fakeBackend(asked) {
  return {
    name: "offpick",
    connect: async () => ({}),
    turns: {
      launchOptions: () => ({ required: ["project", "instance"] }),
      launch: async (_session, spec) => ({ threadId: "th_1", resumed: false, attachments: [], projectId: spec.project, projectTitle: "App", workspaceStrategy: { type: "root" }, branch: null, messageId: "msg_1" }),
      send: async () => ({}),
      landing: async () => ({}),
      wait: async () => ({}),
    },
    models: {
      validate: (_session, args) => ({ modelSelection: { instanceId: args.instanceId, model: args.model, effort: args.effort }, warnings: [] }),
      instanceOf: async () => null,
      set: async () => ({}),
    },
    usage: { read: readUsage, wakeReader: () => ({ forWake: async () => ({}) }) },
    instances: instancesGroup(asked),
    threads: { list: async () => [], get: async () => null, snapshot: async () => ({}), resolveId: async (_s, id) => id, owns: () => false },
  };
}

describe("launch --model auto and pick on a backend that turns instances off", () => {
  it("launch picks the next candidate in a project where the best is off, and the best where it is on", async () => {
    const asked = [];
    const home = mkdtempSync(path.join(tmpdir(), "gd-pick-off-"));
    const unregister = registerBackend(fakeBackend(asked));
    try {
      await withHome(home, async () => {
        process.env[BACKEND_ENV] = "offpick";
        setBotName(BOT_ID, "CoreBot");
        const run = (project, key) =>
          launch({ values: { bot: BOT_ID, project, model: "auto", difficulty: "4", title: `Ship ${key}`, prompt: "Do it.", key }, flags: {}, lists: {} }, "launch", { now: () => NOW });
        const off = await run("App", "k-off-1");
        assert.equal(off.ok, true);
        assert.equal(off.instance, "claudeAgent");
        assert.equal(off.pick.runnerUp, null, "the instance turned off there is no runner-up either");
        const on = await run(OTHER_PROJECT, "k-off-2");
        assert.equal(on.instance, "claudeAgent_work");
        assert.deepEqual(asked.map((a) => a.project), ["App", OTHER_PROJECT]);
      });
    } finally {
      unregister();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("pick takes --project, else the project of the T3 thread running it, for difficulty and review picks", async () => {
    const asked = [];
    const worker = openWorker({ backend: fakeBackend(asked) });
    const pick = (values, env = {}) => pickCmd({ values, flags: { compact: true } }, "pick", { worker, env, now: () => NOW, readWorkingThreads: readLoad });
    assert.equal((await pick({ difficulty: "4", project: PROJECT_UUID })).instance, "claudeAgent");
    assert.equal((await pick({ difficulty: "4", project: OTHER_PROJECT })).instance, "claudeAgent_work");
    assert.equal((await pick({ difficulty: "4" }, { T3CODE_THREAD_ID: THREAD_ID })).instance, "claudeAgent");
    assert.equal((await pick({ role: "review" }, { T3CODE_THREAD_ID: THREAD_ID })).instance, "claudeAgent");
    assert.equal((await pick({ difficulty: "4", project: OTHER_PROJECT }, { T3CODE_THREAD_ID: THREAD_ID })).instance, "claudeAgent_work", "--project wins");
    assert.equal((await pick({ difficulty: "4" })).instance, "claudeAgent_work", "no project: only what is off everywhere");
    assert.deepEqual(asked.map(({ project, threadId }) => ({ project, threadId })), [
      { project: PROJECT_UUID, threadId: undefined },
      { project: OTHER_PROJECT, threadId: undefined },
      { project: undefined, threadId: THREAD_ID },
      { project: undefined, threadId: THREAD_ID },
      { project: OTHER_PROJECT, threadId: THREAD_ID },
      { project: undefined, threadId: undefined },
    ]);
  });
});
