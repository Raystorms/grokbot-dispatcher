/**
 * Golden (characterization) tests of `launch --dry-run`'s JSON: each scenario runs launch against a fake backend
 * (test/golden-helpers.js) in a fresh home and compares the JSON it would print byte for byte with the string recorded
 * here. They pin what the dry run prints while its code moves onto the launch stages; a change to its output is a change
 * to these strings, made on purpose. A step without `--dry-run` is a real launch, run first to set up a key.
 *
 * GOLDEN_PRINT=1 prints each scenario's JSON to stderr.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as launch } from "../lib/cli/commands/launch.js";
import { setBotName } from "../lib/state/bots.js";
import { withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";
import { freshFx, gitRepo, goldenBackend, normalize, printed } from "./golden-helpers.js";

let fx;
const fake = goldenBackend("golden-dry", () => fx);

const DRY = { "dry-run": true };
const base = (extra = {}) => ({ bot: BOT_ID, project: "proj_1", instance: "claudeAgent", model: "opus", title: "Fix the build", prompt: "Fix it.", ...extra });
const auto = (extra = {}) => base({ instance: undefined, model: "auto", difficulty: "3", ...extra });

/** A reviewer pick that reads nothing. */
const REVIEWER = async () => ({ instance: "codex", model: "gpt-review", effort: "high", reason: "review pick", reviewWith: "codex gpt-review high" });
/** An auto pick that reads nothing. */
const PICK = async () => ({ difficulty: 3, instance: "claudeAgent", model: "sonnet", effort: "medium", reason: "most room", runnerUp: { instance: "antigravity", model: "gemini" }, tieBreak: "load", workingThreads: 2 });
const PICK_FAILS = async () => {
  throw Object.assign(new Error("usage could not be read"), { code: "usage-unreadable" });
};
const ALL_UNDER_FLOOR = async () => {
  throw Object.assign(new Error("no candidate"), {
    code: "no-eligible-candidate",
    details: { floor: 15, belowFloor: [{ instance: "claudeAgent", model: "opus", windowId: "five_hour", percentLeft: 5, floor: 15, resetsAt: "2026-11-20T14:00:00.000Z" }] },
  });
};
const refused = (message, code) => Object.assign(new Error(message), { code });

/**
 * Each scenario: `steps` run in order in one home (`setup` first, in it); every step's printed JSON is compared. A step
 * is `{ values, flags, lists, deps, fx }`, or the scenario a function of the home that returns one.
 */
const SCENARIOS = {
  "missing options": { steps: [{ values: { bot: BOT_ID, model: "opus", title: "Fix", prompt: "hi" }, flags: DRY }] },
  "explicit, clean": {
    steps: [{ values: base({ effort: "high", "pause-at": "20", "pause-at-weekly": "5", group: "g1", runtime: "approval-required" }), flags: { ...DRY, "keep-open": true } }],
  },
  "explicit with review and warnings": {
    steps: [
      {
        values: base({ branch: "feat/x", base: "main" }),
        flags: { ...DRY, force: true },
        deps: { resolveReviewer: REVIEWER },
        fx: { validate: { warnings: ["model warning"] }, launch: { extra: { warnings: ["backend warning"], checkout: { base: "main" }, session: { sessionId: "s_1" }, runtimeMode: "full-access", runtimeFrom: "settings" } } },
      },
    ],
  },
  "unnamed bot, missing attachment and model refused": (home) => ({
    named: false,
    steps: [{ values: base(), flags: DRY, lists: { attach: [path.join(home, "gone.txt")] }, fx: { validate: { error: refused("model opus is not on claudeAgent", "model-invalid") } } }],
  }),
  "project not found": { steps: [{ values: base({ project: "nope" }), flags: DRY }] },
  "auto pick": { steps: [{ values: auto(), flags: DRY, deps: { resolveAutoPick: PICK } }] },
  "auto pick would hold": { steps: [{ values: auto(), flags: DRY, deps: { resolveAutoPick: ALL_UNDER_FLOOR } }] },
  "auto pick fails, with an unnamed bot and a missing attachment": (home) => ({
    named: false,
    steps: [{ values: auto(), flags: DRY, lists: { attach: [path.join(home, "gone.txt")] }, deps: { resolveAutoPick: PICK_FAILS } }],
  }),
  "key replay": {
    steps: [
      { values: base({ key: "k-1" }), flags: { force: true } },
      { values: base({ key: "k-1" }), flags: { ...DRY, force: true }, fx: { validate: { warnings: ["model warning"] } } },
    ],
  },
  "key replay of an auto pick, with the picked model's warnings": {
    steps: [
      { values: auto({ key: "k-auto" }), deps: { prepicked: await PICK() } },
      { values: auto({ key: "k-auto" }), flags: DRY, deps: { resolveAutoPick: PICK }, fx: { validate: { warnings: ["picked model warning"] } } },
    ],
  },
  "key replay blocked by a pick that fails": {
    steps: [
      { values: auto({ key: "k-auto2" }), deps: { prepicked: await PICK() } },
      { values: auto({ key: "k-auto2" }), flags: DRY, deps: { resolveAutoPick: PICK_FAILS } },
    ],
  },
  "key reused for another launch": {
    steps: [
      { values: base({ key: "k-2" }), flags: { force: true } },
      { values: base({ key: "k-2", title: "Something else" }), flags: DRY },
    ],
  },
  "prepared worktree": (home) => ({
    steps: [
      {
        values: base({ "repo-path": path.join(home, "repo"), branch: "feat/wt" }),
        flags: { ...DRY, worktree: true, "skip-lfs": true },
        deps: { resolveReviewer: REVIEWER },
        fx: { prepare: { extra: { upstream: { remote: "origin", branch: "feat/wt" }, warning: "prepare warning", reusedDiscarded: { branch: "old" } } } },
      },
    ],
  }),
  "prepared worktree from the project's folder, prepare refused": {
    steps: [{ values: base({ review: "off" }), flags: { ...DRY, worktree: true }, fx: { prepare: { error: refused("branch in use", "worktree-branch-busy") } } }],
  },
  "worktree without a folder": {
    steps: [{ values: base({ review: "off" }), flags: { ...DRY, worktree: true }, fx: { projects: [{ id: "proj_1", title: "App" }] } }],
  },
  "worktree path used as it is": (home) => ({
    setup: () => gitRepo(path.join(home, "wtp"), "feat/wtp"),
    steps: [{ values: base({ "worktree-path": path.join(home, "wtp"), branch: "feat/wtp", review: "off" }), flags: { ...DRY, worktree: true, "skip-lfs": true } }],
  }),
  "worktree path on another branch": (home) => ({
    setup: () => gitRepo(path.join(home, "wtp"), "feat/other"),
    steps: [{ values: base({ "worktree-path": path.join(home, "wtp"), branch: "feat/wtp", review: "off" }), flags: { ...DRY, worktree: true } }],
  }),
  "worktree path gone": (home) => ({
    steps: [{ values: base({ "worktree-path": path.join(home, "gone-wt"), branch: "feat/gone", review: "off" }), flags: { ...DRY, worktree: true } }],
  }),
  "backend refuses the launch with problems": {
    steps: [
      {
        values: base({ review: "off" }),
        flags: DRY,
        fx: { launch: { error: Object.assign(new Error("refused"), { problems: [{ check: "runtime", error: "bad runtime", fix: "Pick another.", code: "runtime-invalid" }, { check: "prompt", error: "too long" }] }) } },
      },
    ],
  },
  "attachment": (home) => ({ steps: [{ values: base({ review: "off" }), flags: DRY, lists: { attach: [path.join(home, "notes.txt")] } }] }),
};

const GOLDEN = {
  "missing options": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"launch requires --bot --project --instance --model --title (`project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out)\",\"hint\":\"Pass --project <value>, --instance <value>, or set a project default with `project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out.\",\"problems\":[{\"check\":\"required\",\"error\":\"launch requires --bot --project --instance --model --title (`project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out)\",\"fix\":\"Pass --project <value>, --instance <value>, or set a project default with `project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out.\"}]}",
  ],
  "explicit, clean": [
    "{\"ok\":true,\"dryRun\":true,\"backend\":\"golden-dry\",\"title\":\"CoreBot · Fix the build\",\"projectId\":\"proj_1\",\"project\":{\"id\":\"proj_1\",\"title\":\"App\",\"workspaceRoot\":\"<HOME>/repo\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"flag\",\"model\":\"opus\",\"modelSelection\":{\"instanceId\":\"claudeAgent\",\"model\":\"opus\",\"effort\":\"high\"},\"workspaceStrategy\":{\"type\":\"local\"},\"branch\":null,\"pauseAt\":20,\"pauseAtWeekly\":5,\"pauseThresholds\":{\"session\":20,\"weekly\":5,\"from\":{\"session\":\"thread\",\"weekly\":\"thread\"}},\"group\":\"g1\",\"keepOpen\":true,\"runtimeMode\":\"approval-required\",\"runtimeFrom\":\"flag\"}",
  ],
  "explicit with review and warnings": [
    "{\"ok\":true,\"dryRun\":true,\"backend\":\"golden-dry\",\"title\":\"CoreBot · Fix the build\",\"projectId\":\"proj_1\",\"project\":{\"id\":\"proj_1\",\"title\":\"App\",\"workspaceRoot\":\"<HOME>/repo\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"flag\",\"model\":\"opus\",\"modelSelection\":{\"instanceId\":\"claudeAgent\",\"model\":\"opus\"},\"workspaceStrategy\":{\"type\":\"local\"},\"branch\":\"feat/x\",\"checkout\":{\"base\":\"main\"},\"session\":{\"sessionId\":\"s_1\"},\"pauseAt\":null,\"pauseAtWeekly\":null,\"noPause\":\"force\",\"pauseThresholds\":{\"session\":null,\"weekly\":null,\"from\":{\"session\":\"thread\",\"weekly\":\"thread\"}},\"review\":{\"instance\":\"codex\",\"model\":\"gpt-review\",\"effort\":\"high\",\"reviewWith\":\"codex gpt-review high\",\"reason\":\"review pick\"},\"runtimeMode\":\"full-access\",\"runtimeFrom\":\"settings\",\"warnings\":[\"model warning\",\"backend warning\"]}",
  ],
  "unnamed bot, missing attachment and model refused": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"No display name is kept for bot <BOT> yet: pass --bot-name <name> (once; it is kept, and a later --bot-name renames the bot)\\nAttachment not found: <HOME>/gone.txt\\nmodel opus is not on claudeAgent\",\"problems\":[{\"check\":\"bot-name\",\"error\":\"No display name is kept for bot <BOT> yet: pass --bot-name <name> (once; it is kept, and a later --bot-name renames the bot)\",\"fix\":\"Pass --bot-name <your display name> (with --bot <BOT>) so threads are titled with your name.\",\"code\":\"bot-name-missing\"},{\"check\":\"attachments\",\"error\":\"Attachment not found: <HOME>/gone.txt\",\"fix\":\"Fix or remove the invalid --attach path/URL (local file or public https:// link within size limits).\"},{\"check\":\"model\",\"error\":\"model opus is not on claudeAgent\",\"fix\":\"Pick a supported --model for instance \\\"claudeAgent\\\".\"}]}",
  ],
  "project not found": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"Project not found for \\\"nope\\\" (use id, title, or workspaceRoot)\",\"hint\":\"Pass an existing --project (available: App; run \\\"grokbot-dispatcher projects\\\" for the full list, or register one with \\\"project add\\\").\",\"problems\":[{\"check\":\"project\",\"error\":\"Project not found for \\\"nope\\\" (use id, title, or workspaceRoot)\",\"fix\":\"Pass an existing --project (available: App; run \\\"grokbot-dispatcher projects\\\" for the full list, or register one with \\\"project add\\\").\"}]}",
  ],
  "auto pick": [
    "{\"ok\":true,\"dryRun\":true,\"backend\":\"golden-dry\",\"title\":\"CoreBot · Fix the build\",\"projectId\":\"proj_1\",\"project\":{\"id\":\"proj_1\",\"title\":\"App\",\"workspaceRoot\":\"<HOME>/repo\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"auto\",\"model\":\"sonnet\",\"modelSelection\":{\"instanceId\":\"claudeAgent\",\"model\":\"sonnet\",\"effort\":\"medium\"},\"effort\":\"medium\",\"pick\":{\"difficulty\":3,\"instance\":\"claudeAgent\",\"model\":\"sonnet\",\"effort\":\"medium\",\"reason\":\"most room\",\"runnerUp\":{\"instance\":\"antigravity\",\"model\":\"gemini\"}},\"workspaceStrategy\":{\"type\":\"local\"},\"branch\":null,\"pauseThresholds\":{\"session\":10,\"weekly\":2,\"from\":{\"session\":\"default\",\"weekly\":\"default\"}},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
  ],
  "auto pick would hold": [
    "{\"ok\":true,\"dryRun\":true,\"backend\":\"golden-dry\",\"title\":\"CoreBot · Fix the build\",\"projectId\":\"proj_1\",\"project\":{\"id\":\"proj_1\",\"title\":\"App\",\"workspaceRoot\":\"<HOME>/repo\"},\"model\":\"auto\",\"wouldHold\":{\"reason\":\"Held: all difficulty 3 candidates below 15% session floor (claudeAgent/opus five_hour 5% < 15% (resets <TIME>)); expected start <TIME>\",\"blockedBy\":[{\"instance\":\"claudeAgent\",\"model\":\"opus\",\"windowId\":\"five_hour\",\"percentLeft\":5,\"floor\":15,\"resetsAt\":\"<TIME>\"}],\"expectedStartAt\":\"<TIME>\"},\"workspaceStrategy\":{\"type\":\"local\"},\"branch\":null,\"pauseThresholds\":{\"session\":10,\"weekly\":2,\"from\":{\"session\":\"default\",\"weekly\":\"default\"}},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
  ],
  "auto pick fails, with an unnamed bot and a missing attachment": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"usage could not be read\\nNo display name is kept for bot <BOT> yet: pass --bot-name <name> (once; it is kept, and a later --bot-name renames the bot)\\nAttachment not found: <HOME>/gone.txt\",\"problems\":[{\"check\":\"model\",\"error\":\"usage could not be read\",\"fix\":\"Run \\\"grokbot-dispatcher pick --difficulty <1-5>\\\" to see the candidates, or pass an explicit --instance and --model.\"},{\"check\":\"bot-name\",\"error\":\"No display name is kept for bot <BOT> yet: pass --bot-name <name> (once; it is kept, and a later --bot-name renames the bot)\",\"fix\":\"Pass --bot-name <your display name> (with --bot <BOT>) so threads are titled with your name.\",\"code\":\"bot-name-missing\"},{\"check\":\"attachments\",\"error\":\"Attachment not found: <HOME>/gone.txt\",\"fix\":\"Fix or remove the invalid --attach path/URL (local file or public https:// link within size limits).\"}]}",
  ],
  "key replay": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"pauseAt\":null,\"pauseAtWeekly\":null,\"noPause\":\"force\",\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
    "{\"ok\":true,\"dryRun\":true,\"wouldReplay\":true,\"key\":\"k-1\",\"replay\":{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"pauseAt\":null,\"pauseAtWeekly\":null,\"noPause\":\"force\",\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"},\"backend\":\"golden-dry\",\"warnings\":[\"model warning\"]}",
  ],
  "key replay of an auto pick, with the picked model's warnings": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"auto\",\"model\":\"sonnet\",\"effort\":\"medium\",\"reason\":\"most room\",\"pick\":{\"difficulty\":3,\"instance\":\"claudeAgent\",\"model\":\"sonnet\",\"effort\":\"medium\",\"reason\":\"most room\",\"tieBreak\":\"load\",\"workingThreads\":2,\"runnerUp\":{\"instance\":\"antigravity\",\"model\":\"gemini\"}},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
    "{\"ok\":true,\"dryRun\":true,\"wouldReplay\":true,\"key\":\"k-auto\",\"replay\":{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"auto\",\"model\":\"sonnet\",\"effort\":\"medium\",\"reason\":\"most room\",\"pick\":{\"difficulty\":3,\"instance\":\"claudeAgent\",\"model\":\"sonnet\",\"effort\":\"medium\",\"reason\":\"most room\",\"tieBreak\":\"load\",\"workingThreads\":2,\"runnerUp\":{\"instance\":\"antigravity\",\"model\":\"gemini\"}},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"},\"backend\":\"golden-dry\",\"warnings\":[\"picked model warning\"]}",
  ],
  "key replay blocked by a pick that fails": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"auto\",\"model\":\"sonnet\",\"effort\":\"medium\",\"reason\":\"most room\",\"pick\":{\"difficulty\":3,\"instance\":\"claudeAgent\",\"model\":\"sonnet\",\"effort\":\"medium\",\"reason\":\"most room\",\"tieBreak\":\"load\",\"workingThreads\":2,\"runnerUp\":{\"instance\":\"antigravity\",\"model\":\"gemini\"}},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
    "{\"ok\":false,\"dryRun\":true,\"error\":\"usage could not be read\",\"hint\":\"Run \\\"grokbot-dispatcher pick --difficulty <1-5>\\\" to see the candidates, or pass an explicit --instance and --model.\",\"problems\":[{\"check\":\"model\",\"error\":\"usage could not be read\",\"fix\":\"Run \\\"grokbot-dispatcher pick --difficulty <1-5>\\\" to see the candidates, or pass an explicit --instance and --model.\"}]}",
  ],
  "key reused for another launch": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"pauseAt\":null,\"pauseAtWeekly\":null,\"noPause\":\"force\",\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
    "{\"ok\":false,\"dryRun\":true,\"error\":\"--key \\\"k-2\\\" was used for another message: use a new key\",\"code\":\"command-key-reused\",\"hint\":\"Use a new --key for a different launch, or re-run with the original flags to replay.\",\"problems\":[{\"check\":\"key\",\"error\":\"--key \\\"k-2\\\" was used for another message: use a new key\",\"fix\":\"Use a new --key for a different launch, or re-run with the original flags to replay.\",\"code\":\"command-key-reused\"}]}",
  ],
  "prepared worktree": [
    "{\"ok\":true,\"dryRun\":true,\"backend\":\"golden-dry\",\"title\":\"CoreBot · Fix the build\",\"projectId\":\"proj_1\",\"project\":{\"id\":\"proj_1\",\"title\":\"App\",\"workspaceRoot\":\"<HOME>/repo\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"flag\",\"model\":\"opus\",\"modelSelection\":{\"instanceId\":\"claudeAgent\",\"model\":\"opus\"},\"workspaceStrategy\":{\"type\":\"worktree\"},\"worktree\":{\"action\":\"create\",\"reused\":false,\"path\":\"<HOME>/wt-1\",\"branch\":\"feat/wt\",\"base\":\"main\",\"baseSha\":\"b1\",\"fastForwarded\":false,\"skipLfs\":true,\"reusedDiscarded\":{\"branch\":\"old\"},\"upstream\":{\"remote\":\"origin\",\"branch\":\"feat/wt\"}},\"branch\":\"feat/wt\",\"pauseThresholds\":{\"session\":10,\"weekly\":2,\"from\":{\"session\":\"default\",\"weekly\":\"default\"}},\"review\":{\"instance\":\"codex\",\"model\":\"gpt-review\",\"effort\":\"high\",\"reviewWith\":\"codex gpt-review high\",\"reason\":\"review pick\"},\"skipLfs\":true,\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"warnings\":[\"prepare warning\"]}",
  ],
  "prepared worktree from the project's folder, prepare refused": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"branch in use\",\"code\":\"worktree-branch-busy\",\"hint\":\"Check the repository, worktree path, and branch state, then try again.\",\"problems\":[{\"check\":\"branch\",\"error\":\"branch in use\",\"fix\":\"Check the repository, worktree path, and branch state, then try again.\",\"code\":\"worktree-branch-busy\"}]}",
  ],
  "worktree without a folder": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"--worktree needs --repo-path: the project \\\"proj_1\\\" has no folder the golden-dry backend knows\",\"code\":\"worktree-missing\",\"hint\":\"Pass --repo-path <the repository's folder>.\",\"problems\":[{\"check\":\"worktree\",\"error\":\"--worktree needs --repo-path: the project \\\"proj_1\\\" has no folder the golden-dry backend knows\",\"fix\":\"Pass --repo-path <the repository's folder>.\",\"code\":\"worktree-missing\"}]}",
  ],
  "worktree path used as it is": [
    "{\"ok\":true,\"dryRun\":true,\"backend\":\"golden-dry\",\"title\":\"CoreBot · Fix the build\",\"projectId\":\"proj_1\",\"project\":{\"id\":\"proj_1\",\"title\":\"App\",\"workspaceRoot\":\"<HOME>/repo\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"flag\",\"model\":\"opus\",\"modelSelection\":{\"instanceId\":\"claudeAgent\",\"model\":\"opus\"},\"workspaceStrategy\":{\"type\":\"worktree\"},\"worktree\":{\"action\":\"use-existing\",\"reused\":true,\"path\":\"<HOME>/wtp\",\"branch\":\"feat/wtp\"},\"branch\":\"feat/wtp\",\"pauseThresholds\":{\"session\":10,\"weekly\":2,\"from\":{\"session\":\"default\",\"weekly\":\"default\"}},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"warnings\":[\"--skip-lfs changed nothing: <HOME>/wtp is there and is used as it is, with its LFS content (only a worktree that is gone is made again without it)\"]}",
  ],
  "worktree path on another branch": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"<HOME>/wtp has branch \\\"feat/other\\\" checked out, not \\\"feat/wtp\\\".\",\"code\":\"worktree-branch-mismatch\",\"hint\":\"Launch with --branch feat/other to work on what is there, or switch <HOME>/wtp to feat/wtp first.\",\"worktreePath\":\"<HOME>/wtp\",\"problems\":[{\"check\":\"branch\",\"error\":\"<HOME>/wtp has branch \\\"feat/other\\\" checked out, not \\\"feat/wtp\\\".\",\"fix\":\"Launch with --branch feat/other to work on what is there, or switch <HOME>/wtp to feat/wtp first.\",\"code\":\"worktree-branch-mismatch\",\"worktreePath\":\"<HOME>/wtp\"}]}",
  ],
  "worktree path gone": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"<HOME>/gone-wt has no branch checked out (detached HEAD, or not a git worktree), not \\\"feat/gone\\\".\",\"code\":\"worktree-branch-mismatch\",\"hint\":\"Check out feat/gone in <HOME>/gone-wt first, or launch with --worktree --repo-path <repo> --branch feat/gone.\",\"worktreePath\":\"<HOME>/gone-wt\",\"problems\":[{\"check\":\"branch\",\"error\":\"<HOME>/gone-wt has no branch checked out (detached HEAD, or not a git worktree), not \\\"feat/gone\\\".\",\"fix\":\"Check out feat/gone in <HOME>/gone-wt first, or launch with --worktree --repo-path <repo> --branch feat/gone.\",\"code\":\"worktree-branch-mismatch\",\"worktreePath\":\"<HOME>/gone-wt\"}]}",
  ],
  "backend refuses the launch with problems": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"bad runtime\\ntoo long\",\"problems\":[{\"check\":\"runtime\",\"error\":\"bad runtime\",\"fix\":\"Pick another.\"},{\"check\":\"prompt\",\"error\":\"too long\",\"fix\":\"Check the repository, worktree path, and branch state, then try again.\"}]}",
  ],
  "attachment": [
    "{\"ok\":true,\"dryRun\":true,\"backend\":\"golden-dry\",\"title\":\"CoreBot · Fix the build\",\"projectId\":\"proj_1\",\"project\":{\"id\":\"proj_1\",\"title\":\"App\",\"workspaceRoot\":\"<HOME>/repo\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"flag\",\"model\":\"opus\",\"modelSelection\":{\"instanceId\":\"claudeAgent\",\"model\":\"opus\"},\"workspaceStrategy\":{\"type\":\"local\"},\"branch\":null,\"pauseThresholds\":{\"session\":10,\"weekly\":2,\"from\":{\"session\":\"default\",\"weekly\":\"default\"}},\"attachments\":[{\"name\":\"notes.txt\",\"type\":\"file\",\"mimeType\":\"text/plain\",\"sizeBytes\":6}],\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\"}",
  ],
};

async function runScenario(name) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-dry-golden-"));
  const scenario = typeof SCENARIOS[name] === "function" ? SCENARIOS[name](home) : SCENARIOS[name];
  const unregister = registerBackend(fake);
  try {
    return await withHome(home, async () => {
      process.env[BACKEND_ENV] = fake.name;
      mkdirSync(path.join(home, "repo"));
      writeFileSync(path.join(home, "notes.txt"), "notes\n");
      if (scenario.named !== false) setBotName(BOT_ID, "CoreBot");
      scenario.setup?.();
      const out = [];
      for (const step of scenario.steps) {
        fx = { ...freshFx(home), ...(step.fx ?? {}) };
        const parsed = { values: step.values, flags: step.flags ?? {}, lists: step.lists ?? {} };
        out.push(normalize(await printed(() => launch(parsed, "launch", step.deps ?? {})), home));
      }
      return out;
    });
  } finally {
    unregister();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("launch --dry-run golden JSON", () => {
  for (const name of Object.keys(SCENARIOS)) {
    it(`prints the recorded JSON: ${name}`, async () => {
      const out = await runScenario(name);
      if (process.env.GOLDEN_PRINT) process.stderr.write(`GOLDEN ${JSON.stringify(name)}: ${JSON.stringify(out)}\n`);
      assert.deepEqual(out, GOLDEN[name]);
    });
  }
});
