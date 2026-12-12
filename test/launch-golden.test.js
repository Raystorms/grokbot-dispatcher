/**
 * Golden (characterization) tests of `launch`'s JSON: each scenario runs the command against a fake backend in a
 * fresh home and compares the JSON it would print (its output, or the failure bin/grokbot-dispatcher.mjs prints for
 * what it throws) byte for byte with the string recorded here. They pin what launch prints while its code moves
 * around; a change to launch's output is a change to these strings, made on purpose.
 *
 * What differs from run to run is put back to a fixed name before comparing: the test's home folder (<HOME>), the
 * bot's ID (<BOT>) and a held launch's id (<HOLD>); a path under the home is written with `/`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { run as launch } from "../lib/cli/commands/launch.js";
import { failureFields } from "../lib/cli/failure.js";
import { CommandFailure, captureFailures } from "../lib/cli/output.js";
import { redactedError } from "../lib/redact.js";
import { withFakeBackend } from "./helpers/fake-backend.js";
import { tempDir } from "./helpers/temp.js";
import { BOT_ID } from "./fixtures.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const isoIn = (ms) => new Date(NOW + ms).toISOString();

const win = (id, remainingPercent, resetsAt, kind = "session") => ({ id, label: id, kind, usedPercent: 100 - remainingPercent, remainingPercent, resetsAt });
const account = (instanceId, windows) => ({ instanceId, driver: instanceId, authStatus: "authenticated", limitsAvailable: true, windows });

/** Usage where every window has room. */
const ROOMY = () => ({
  accounts: [
    account("claudeAgent", [win("five_hour", 80, isoIn(2 * HOUR_MS)), win("seven_day", 80, isoIn(3.5 * DAY_MS), "weekly")]),
    account("antigravity", [win("gemini-5h", 80, isoIn(HOUR_MS)), win("gemini-weekly", 80, isoIn(3.5 * DAY_MS), "weekly")]),
  ],
});
/** Usage where every 5-hour window is nearly spent. */
const SPENT = () => ({
  accounts: [
    account("claudeAgent", [win("five_hour", 5, isoIn(2 * HOUR_MS)), win("seven_day", 80, isoIn(3.5 * DAY_MS), "weekly")]),
    account("antigravity", [win("gemini-5h", 8, isoIn(HOUR_MS)), win("gemini-weekly", 70, isoIn(3.5 * DAY_MS), "weekly")]),
    account("codex", [win("primary", 6, isoIn(3 * HOUR_MS)), win("secondary", 60, isoIn(3.5 * DAY_MS), "weekly")]),
  ],
});

/** What a scenario sets on the fake backend; reset before each one. */
let fx;
const resetFx = () => {
  fx = { usage: ROOMY, validate: null, launch: null, prepare: null, wait: null, launched: [] };
};
resetFx();

const fake = {
  name: "golden",
  connect: async () => ({}),
  turns: {
    launchOptions: () => ({ required: ["project", "instance"], optional: [] }),
    launch: async (_session, spec) => {
      fx.launched.push(spec);
      if (fx.launch?.error) throw fx.launch.error;
      return {
        threadId: `th_${fx.launched.length}`,
        resumed: false,
        attachments: spec.attachments.map((a) => ({ ...a })),
        projectId: spec.project,
        projectTitle: "App",
        workspaceStrategy: { type: spec.workspace.type },
        branch: spec.workspace.branch ?? null,
        messageId: `msg_${fx.launched.length}`,
        ...(fx.launch?.extra ?? {}),
      };
    },
    send: async () => ({}),
    landing: async () => ({}),
    wait: async (_session, threadId) => fx.wait ?? { ok: true, threadId, status: "completed", text: "Done." },
  },
  models: {
    validate: (_session, args) => {
      if (fx.validate?.error) throw fx.validate.error;
      return {
        modelSelection: { instanceId: args.instanceId, model: args.model, ...(args.effort ? { effort: args.effort } : {}) },
        warnings: fx.validate?.warnings ?? [],
      };
    },
    instanceOf: async () => null,
    set: async () => ({}),
  },
  usage: {
    read: async () => fx.usage(),
    wakeReader: () => ({ forWake: async () => ({}) }),
  },
  worktrees: {
    prepare: async (_session, spec) => {
      if (fx.prepare?.error) throw fx.prepare.error;
      return {
        path: path.join(spec.repoPath, "..", "wt-1"),
        branch: spec.branch ?? "grok/wt-1",
        base: spec.base ?? "main",
        baseSha: "b1",
        headSha: "h1",
        fastForwarded: false,
        skipLfs: Boolean(spec.skipLfs),
        ...(fx.prepare?.extra ?? {}),
      };
    },
    holders: async () => [],
  },
  threads: {
    list: async () => [],
    get: async () => null,
    snapshot: async () => ({}),
    resolveId: async (_s, id) => id,
    owns: () => false,
  },
};

/** A reviewer pick that reads nothing. */
const REVIEWER = async () => ({ instance: "codex", model: "gpt-review", effort: "high", reason: "review pick", reviewWith: "codex gpt-review high" });

/** The JSON the CLI prints for one launch: its output, or the failure bin/grokbot-dispatcher.mjs prints for what it throws. */
async function printed(parsed, deps) {
  try {
    const out = await captureFailures(() => launch(parsed, "launch", deps));
    return JSON.stringify(out);
  } catch (e) {
    if (e instanceof CommandFailure) return JSON.stringify(e.payload);
    return JSON.stringify({ ok: false, error: redactedError(e), ...failureFields(e) });
  }
}

/** Put what differs from run to run back to fixed names. */
function normalize(json, home) {
  const escaped = JSON.stringify(home).slice(1, -1);
  return json
    .split(escaped)
    .join("<HOME>")
    .split(BOT_ID)
    .join("<BOT>")
    .replace(/"holdId":"[^"]+"/g, '"holdId":"<HOLD>"')
    .replace(/<HOME>[^"\s]*/g, (p) => p.replaceAll("\\\\", "/"));
}

const base = (extra = {}) => ({ bot: BOT_ID, project: "proj_1", instance: "claudeAgent", model: "opus", title: "Fix the build", prompt: "Fix it.", ...extra });

/**
 * Each scenario: `steps` launches run in order in one home (`setup` runs first, in it); every step's printed JSON is
 * compared. A step is `{ values, flags, lists, deps, fx }` (`fx` set on the fake for that step), or a function of the
 * home that returns one.
 */
const SCENARIOS = {
  "missing options": { named: false, steps: [{ values: { bot: BOT_ID, model: "opus", title: "Fix", prompt: "hi" } }] },
  "unknown flag and bad review": { steps: [{ values: base({ review: "maybe", colour: "red" }), flags: { shiny: true } }] },
  "bot without a display name": { named: false, steps: [{ values: base() }] },
  "model refused": { steps: [{ values: base(), fx: { validate: { error: Object.assign(new Error("model opus is not on claudeAgent"), { code: "model-invalid" }) } } }] },
  "explicit launch": {
    steps: [
      {
        values: base({ effort: "high", "pause-at": "20", "pause-at-weekly": "5", group: "g1", runtime: "approval-required" }),
        flags: { "keep-open": true },
        deps: { now: () => NOW },
      },
    ],
  },
  "explicit launch with --force and warnings": {
    steps: [
      {
        values: base(),
        flags: { force: true },
        fx: { validate: { warnings: ["model warning"] }, launch: { extra: { warnings: ["backend warning"], recovered: { warning: "recovered after a lost reply" }, session: { sessionId: "s_1", open: "agent open s_1" }, runtimeMode: "full-access", runtimeFrom: "settings" } } },
      },
    ],
  },
  "explicit launch held under its floor": { steps: [{ values: base({ key: "k-1" }), flags: { wait: true }, deps: { now: () => NOW }, fx: { usage: SPENT } }] },
  "explicit launch with --no-pause": { steps: [{ values: base(), flags: { "no-pause": true }, deps: { now: () => NOW }, fx: { usage: SPENT } }] },
  "auto pick launch": {
    steps: [
      {
        values: base({ instance: undefined, model: "auto", difficulty: "3" }),
        deps: {
          now: () => NOW,
          prepicked: { difficulty: 3, instance: "claudeAgent", model: "sonnet", effort: "medium", reason: "most room", runnerUp: { instance: "antigravity", model: "gemini" }, tieBreak: "load", workingThreads: 2 },
        },
      },
    ],
  },
  "auto pick held": { steps: [{ values: base({ instance: undefined, model: "auto", difficulty: "5", key: "k-auto" }), deps: { now: () => NOW }, fx: { usage: SPENT } }, { values: base({ instance: undefined, model: "auto", difficulty: "5", key: "k-auto" }), deps: { now: () => NOW }, fx: { usage: SPENT } }] },
  "auto pick forced": { steps: [{ values: base({ instance: undefined, model: "auto", difficulty: "5" }), flags: { force: true }, deps: { now: () => NOW }, fx: { usage: SPENT } }] },
  "key replay": { steps: [{ values: base({ key: "k-2" }), deps: { now: () => NOW } }, { values: base({ key: "k-2" }), deps: { now: () => NOW } }] },
  "key adopts a launch without one": { steps: [{ values: base(), deps: { now: () => NOW } }, { values: base({ key: "k-3" }), deps: { now: () => NOW } }] },
  "local branch with review and checkout": {
    steps: [
      {
        values: base({ branch: "feat/x", base: "main" }),
        deps: { now: () => NOW, resolveReviewer: REVIEWER },
        fx: { launch: { extra: { checkout: { base: "main", baseSha: "b0", headSha: "h0", fastForwarded: true } } } },
      },
    ],
  },
  "prepared worktree": (home) => ({
    steps: [
      {
        values: base({ "repo-path": path.join(home, "repo"), branch: "feat/wt" }),
        flags: { worktree: true, "skip-lfs": true },
        deps: { now: () => NOW, resolveReviewer: REVIEWER },
        fx: { prepare: { extra: { pr: undefined, upstream: { remote: "origin", branch: "feat/wt" }, recreated: { from: "registered" } } } },
      },
    ],
  }),
  "prepared worktree, launch fails": (home) => ({
    steps: [
      {
        values: base({ "repo-path": path.join(home, "repo"), review: "off" }),
        flags: { worktree: true },
        deps: { now: () => NOW },
        fx: { launch: { error: Object.assign(new Error("the backend refused the thread"), { code: "launch-invalid" }) } },
      },
    ],
  }),
  "worktree prepare fails": (home) => ({
    steps: [{ values: base({ "repo-path": path.join(home, "repo"), review: "off" }), flags: { worktree: true }, deps: { now: () => NOW }, fx: { prepare: { error: Object.assign(new Error("branch in use"), { code: "worktree-busy", hint: "Pick another branch." }) } } }],
  }),
  "attachment and wait": (home) => ({
    steps: [{ values: base(), flags: { wait: true }, lists: { attach: [path.join(home, "notes.txt")] }, deps: { now: () => NOW } }],
  }),
  "worktree path used as it is": (home) => ({
    setup: () => {
      const wt = path.join(home, "wtp");
      mkdirSync(wt);
      const git = (...args) => execFileSync("git", ["-c", "user.name=Alex", "-c", "user.email=alex@example.com", ...args], { cwd: wt, stdio: "ignore" });
      git("init", "-q", "-b", "feat/wtp");
      git("commit", "-q", "--allow-empty", "-m", "init");
    },
    steps: [{ values: base({ "worktree-path": path.join(home, "wtp"), branch: "feat/wtp", review: "off" }), flags: { worktree: true, "skip-lfs": true }, deps: { now: () => NOW } }],
  }),
  "missing attachment": (home) => ({ steps: [{ values: base(), lists: { attach: [path.join(home, "gone.txt")] }, deps: { now: () => NOW } }] }),
};

const GOLDEN = {
  "missing options": [
    "{\"ok\":false,\"error\":\"launch requires --bot --project --instance --model --title (`project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out)\"}",
  ],
  "unknown flag and bad review": [
    "{\"ok\":false,\"error\":\"Unknown launch option \\\"--colour\\\"\\nUnknown launch flag \\\"--shiny\\\"\\nInvalid --review \\\"maybe\\\" (auto or off)\",\"code\":\"launch-invalid\",\"problems\":[{\"check\":\"flags\",\"error\":\"Unknown launch option \\\"--colour\\\"\",\"fix\":\"Remove --colour; run \\\"grokbot-dispatcher help launch\\\" to see valid flags.\"},{\"check\":\"flags\",\"error\":\"Unknown launch flag \\\"--shiny\\\"\",\"fix\":\"Remove --shiny; run \\\"grokbot-dispatcher help launch\\\" to see valid flags.\"},{\"check\":\"flags\",\"error\":\"Invalid --review \\\"maybe\\\" (auto or off)\",\"fix\":\"Pass --review auto (append the review loop with this machine's reviewer) or --review off.\"}]}",
  ],
  "bot without a display name": [
    "{\"ok\":false,\"error\":\"No display name is kept for bot <BOT> yet: pass --bot-name <name> (once; it is kept, and a later --bot-name renames the bot)\",\"code\":\"bot-name-missing\",\"hint\":\"Pass --bot-name <your display name> (with --bot <BOT>) so threads are titled with your name.\"}",
  ],
  "model refused": [
    "{\"ok\":false,\"error\":\"model opus is not on claudeAgent\"}",
  ],
  "explicit launch": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"pauseAt\":20,\"pauseAtWeekly\":5,\"group\":\"g1\",\"keepOpen\":true,\"runtimeMode\":\"approval-required\",\"runtimeFrom\":\"flag\"}",
  ],
  "explicit launch with --force and warnings": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"session\":{\"sessionId\":\"s_1\",\"open\":\"agent open s_1\"},\"pauseAt\":null,\"pauseAtWeekly\":null,\"noPause\":\"force\",\"runtimeMode\":\"full-access\",\"runtimeFrom\":\"settings\",\"recoveredFromLostReply\":true,\"warnings\":[\"model warning\",\"backend warning\",\"recovered after a lost reply\"]}",
  ],
  "explicit launch held under its floor": [
    "{\"ok\":true,\"held\":true,\"holdId\":\"<HOLD>\",\"bot\":\"<BOT>\",\"title\":\"CoreBot · Fix the build\",\"instance\":\"claudeAgent\",\"model\":\"opus\",\"reason\":\"Held: claudeAgent/opus under usage floor (five_hour 5% < 10% (resets 2026-11-20T14:00:00.000Z)); expected start 2026-11-20T14:01:00.000Z\",\"blockedBy\":[{\"instance\":\"claudeAgent\",\"model\":\"opus\",\"windowId\":\"five_hour\",\"label\":\"five_hour\",\"percentLeft\":5,\"floor\":10,\"resetsAt\":\"2026-11-20T14:00:00.000Z\"}],\"expectedStartAt\":\"2026-11-20T14:01:00.000Z\",\"warnings\":[\"--wait ignored while launch is held; a held-launch wake will be sent when it starts\"]}",
  ],
  "explicit launch with --no-pause": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"pauseAt\":null,\"pauseAtWeekly\":null,\"noPause\":\"flag\",\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
  ],
  "auto pick launch": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"auto\",\"model\":\"sonnet\",\"effort\":\"medium\",\"reason\":\"most room\",\"pick\":{\"difficulty\":3,\"instance\":\"claudeAgent\",\"model\":\"sonnet\",\"effort\":\"medium\",\"reason\":\"most room\",\"tieBreak\":\"load\",\"workingThreads\":2,\"runnerUp\":{\"instance\":\"antigravity\",\"model\":\"gemini\"}},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
  ],
  "auto pick held": [
    "{\"ok\":true,\"held\":true,\"holdId\":\"<HOLD>\",\"bot\":\"<BOT>\",\"title\":\"CoreBot · Fix the build\",\"difficulty\":5,\"floor\":15,\"reason\":\"Held: all difficulty 5 candidates below 15% session floor (claudeAgent/opus five_hour 5% < 15% (resets 2026-11-20T14:00:00.000Z), antigravity/gemini-4-neon gemini-5h 8% < 15% (resets 2026-11-20T13:00:00.000Z), codex/gpt-6.3-astra primary 6% < 15% (resets 2026-11-20T15:00:00.000Z)); expected start 2026-11-20T13:01:00.000Z\",\"blockedBy\":[{\"instance\":\"claudeAgent\",\"model\":\"opus\",\"effort\":\"xhigh\",\"windowId\":\"five_hour\",\"label\":\"five_hour\",\"percentLeft\":5,\"floor\":15,\"resetsAt\":\"2026-11-20T14:00:00.000Z\"},{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"high\",\"windowId\":\"gemini-5h\",\"label\":\"gemini-5h\",\"percentLeft\":8,\"floor\":15,\"resetsAt\":\"2026-11-20T13:00:00.000Z\"},{\"instance\":\"codex\",\"model\":\"gpt-6.3-astra\",\"effort\":\"xhigh\",\"windowId\":\"primary\",\"label\":\"primary\",\"percentLeft\":6,\"floor\":15,\"resetsAt\":\"2026-11-20T15:00:00.000Z\"}],\"expectedStartAt\":\"2026-11-20T13:01:00.000Z\"}",
    "{\"ok\":true,\"held\":true,\"holdId\":\"<HOLD>\",\"bot\":\"<BOT>\",\"title\":\"CoreBot · Fix the build\",\"difficulty\":5,\"floor\":15,\"reason\":\"Held: all difficulty 5 candidates below 15% session floor (claudeAgent/opus five_hour 5% < 15% (resets 2026-11-20T14:00:00.000Z), antigravity/gemini-4-neon gemini-5h 8% < 15% (resets 2026-11-20T13:00:00.000Z), codex/gpt-6.3-astra primary 6% < 15% (resets 2026-11-20T15:00:00.000Z)); expected start 2026-11-20T13:01:00.000Z\",\"blockedBy\":[{\"instance\":\"claudeAgent\",\"model\":\"opus\",\"effort\":\"xhigh\",\"windowId\":\"five_hour\",\"label\":\"five_hour\",\"percentLeft\":5,\"floor\":15,\"resetsAt\":\"2026-11-20T14:00:00.000Z\"},{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"high\",\"windowId\":\"gemini-5h\",\"label\":\"gemini-5h\",\"percentLeft\":8,\"floor\":15,\"resetsAt\":\"2026-11-20T13:00:00.000Z\"},{\"instance\":\"codex\",\"model\":\"gpt-6.3-astra\",\"effort\":\"xhigh\",\"windowId\":\"primary\",\"label\":\"primary\",\"percentLeft\":6,\"floor\":15,\"resetsAt\":\"2026-11-20T15:00:00.000Z\"}],\"expectedStartAt\":\"2026-11-20T13:01:00.000Z\",\"replayed\":true}",
  ],
  "auto pick forced": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"auto\",\"model\":\"opus\",\"effort\":\"xhigh\",\"reason\":\"claudeAgent/opus (xhigh): +30% weekly slack (80% left vs 50% expected), 5% session left (forced below 15% floor), 0 running; beats antigravity/gemini-4-neon (high) (+20% slack, 0 running)\",\"pick\":{\"difficulty\":5,\"instance\":\"claudeAgent\",\"model\":\"opus\",\"effort\":\"xhigh\",\"reason\":\"claudeAgent/opus (xhigh): +30% weekly slack (80% left vs 50% expected), 5% session left (forced below 15% floor), 0 running; beats antigravity/gemini-4-neon (high) (+20% slack, 0 running)\",\"forced\":true,\"workingThreads\":0,\"runnerUp\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"high\",\"slack\":20,\"weeklyLeft\":70,\"expectedLeft\":50,\"sessionLeft\":8,\"workingThreads\":0}},\"pauseAt\":null,\"pauseAtWeekly\":null,\"noPause\":\"force\",\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
  ],
  "key replay": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"replayed\":true}",
  ],
  "key adopts a launch without one": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"replayed\":true}",
  ],
  "local branch with review and checkout": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"review\":{\"instance\":\"codex\",\"model\":\"gpt-review\",\"effort\":\"high\",\"reviewWith\":\"codex gpt-review high\",\"reason\":\"review pick\"},\"checkout\":{\"branch\":\"feat/x\",\"base\":\"main\",\"baseSha\":\"b0\",\"headSha\":\"h0\",\"fastForwarded\":true},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
  ],
  "prepared worktree": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"worktree\"},\"review\":{\"instance\":\"codex\",\"model\":\"gpt-review\",\"effort\":\"high\",\"reviewWith\":\"codex gpt-review high\",\"reason\":\"review pick\"},\"skipLfs\":true,\"checkout\":{\"branch\":\"feat/wt\",\"base\":\"main\",\"baseSha\":\"b1\",\"headSha\":\"h1\",\"fastForwarded\":false,\"upstream\":{\"remote\":\"origin\",\"branch\":\"feat/wt\"}},\"worktreeRecreated\":{\"path\":\"<HOME>/wt-1\",\"branch\":\"feat/wt\",\"from\":\"registered\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
  ],
  "prepared worktree, launch fails": [
    "{\"ok\":false,\"error\":\"the backend refused the thread. grokbot-dispatcher had prepared worktree <HOME>/wt-1 on branch grok/wt-1 and kept it; to launch into it, retry with: --worktree --worktree-path <HOME>/wt-1 --branch grok/wt-1\",\"code\":\"launch-invalid\",\"worktreePath\":\"<HOME>/wt-1\",\"branch\":\"grok/wt-1\",\"retry\":\"--worktree --worktree-path <HOME>/wt-1 --branch grok/wt-1\"}",
  ],
  "worktree prepare fails": [
    "{\"ok\":false,\"error\":\"branch in use\"}",
  ],
  "attachment and wait": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"attachments\":[{\"name\":\"notes.txt\",\"type\":\"file\",\"mimeType\":\"text/plain\",\"sizeBytes\":6}],\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"turn\":{\"ok\":true,\"threadId\":\"th_1\",\"status\":\"completed\",\"text\":\"Done.\"}}",
  ],
  "worktree path used as it is": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"worktree\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"warnings\":[\"--skip-lfs changed nothing: <HOME>/wtp is there and is used as it is, with its LFS content (only a worktree that is gone is made again without it)\"]}",
  ],
  "missing attachment": [
    "{\"ok\":false,\"error\":\"Attachment not found: <HOME>/gone.txt\"}",
  ],
};

async function runScenario(name) {
  const home = tempDir("gd-launch-golden-");
  const scenario = typeof SCENARIOS[name] === "function" ? SCENARIOS[name](home) : SCENARIOS[name];
  const setup = () => {
    mkdirSync(path.join(home, "repo"));
    writeFileSync(path.join(home, "notes.txt"), "notes\n");
    scenario.setup?.();
  };
  return withFakeBackend(fake, { home, botName: scenario.named === false ? null : "CoreBot", setup }, async () => {
    const out = [];
    for (const step of scenario.steps) {
      resetFx();
      Object.assign(fx, step.fx ?? {});
      const json = await printed({ values: step.values, flags: step.flags ?? {}, lists: step.lists ?? {} }, step.deps ?? {});
      out.push(normalize(json, home));
    }
    return out;
  });
}

describe("launch golden JSON", () => {
  for (const name of Object.keys(SCENARIOS)) {
    it(`prints the recorded JSON: ${name}`, async () => {
      const out = await runScenario(name);
      if (process.env.LAUNCH_GOLDEN_PRINT) process.stderr.write(`GOLDEN ${JSON.stringify(name)}: ${JSON.stringify(out)}\n`);
      assert.deepEqual(out, GOLDEN[name]);
    });
  }
});
