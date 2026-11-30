/**
 * Golden (characterization) tests of `next`'s JSON, real and `--dry-run`: each scenario keeps a finished thread of the
 * bot's in a fresh home, runs next against a fake backend (test/golden-helpers.js), its launch the real one, and compares
 * the JSON it would print byte for byte with the string recorded here. Only the settle (and making a gone worktree
 * again) is faked, through next's deps; the order they ran in is part of what is compared (`order`). They pin what next
 * prints while its code moves onto the launch stages; a change to its output is a change to these strings, made on purpose.
 *
 * GOLDEN_PRINT=1 prints each scenario's JSON to stderr.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKEND_ENV, registerBackend } from "../lib/backend/index.js";
import { run as next } from "../lib/cli/commands/next.js";
import { setBotName } from "../lib/state/bots.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { withHome } from "./cli-env.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";
import { SPENT, freshFx, gitRepo, goldenBackend, normalize, printed } from "./golden-helpers.js";

let fx;
const fake = goldenBackend("golden-next", () => fx);

const DRY = { "dry-run": true };
const DONE = "th_done";
const values = (extra = {}) => ({ bot: BOT_ID, thread: DONE, title: "Next step", prompt: "Do the next step.", ...extra });

/** The finished thread's record: on the fake backend, in `wt` (a folder under the home) on `feature`. */
const doneRecord = (home, extra = {}) => ({
  bot: BOT_ID,
  threadId: DONE,
  backend: fake.name,
  projectId: "proj_1",
  instanceId: "claudeAgent",
  model: "opus",
  worktreePath: path.join(home, "wt"),
  branch: "feature",
  title: "CoreBot · Done",
  ...extra,
});

/** next's own fakes: the settle (refused with `settleError`) and making a gone worktree again, noted in `order`. */
function nextDeps(home, order, { settleError, recreate, recreateError } = {}) {
  return {
    organizeThread: async ({ thread, action }) => {
      order.push(`${action} ${thread}`);
      if (settleError) throw settleError;
      return { ok: true, threadId: thread, action, settled: true };
    },
    ensureThreadWorktree: async (_worker, rec, opts) => {
      order.push(`ensure ${rec.worktreePath === path.join(home, "gone") ? "gone" : "?"}${opts.dryRun ? " (dry)" : ""}`);
      if (recreateError) throw recreateError;
      // Made again for real (a launch into it checks its branch), as the real one would.
      if (!opts.dryRun) gitRepo(rec.worktreePath, rec.branch);
      return recreate ?? { path: rec.worktreePath, branch: rec.branch, from: "registered", headSha: "h2", repoPath: path.join(home, "repo") };
    },
  };
}

const refused = (message, code) => Object.assign(new Error(message), { code });

/**
 * Each scenario: `record` (the finished thread's, over doneRecord), then `steps` run in order in one home; each step's
 * printed JSON and the order the faked calls ran in are compared. A step is `{ values, flags, lists, deps, fx, opts }`
 * (`opts` for nextDeps).
 */
const SCENARIOS = {
  "same branch: launch, then settle": { steps: [{ values: values() }] },
  "same branch, dry run": { steps: [{ values: values(), flags: DRY }] },
  "new branch: settle, then launch a prepared worktree": { steps: [{ values: values({ branch: "feature-2" }) }] },
  "new branch, dry run": { steps: [{ values: values({ branch: "feature-2" }), flags: DRY }] },
  "new branch under the floor: held, nothing settled": { steps: [{ values: values({ branch: "feature-2" }), fx: { usage: SPENT } }] },
  "new branch, auto pick: picked, settled, launched": {
    record: { model: "auto" },
    steps: [{ values: values({ branch: "feature-2", model: "auto", difficulty: "3" }) }],
  },
  "new branch, launch refused after the settle": {
    steps: [{ values: values({ branch: "feature-2" }), fx: { launch: { error: refused("the backend refused the thread", "launch-invalid") } } }],
  },
  "settle refused after the launch": { steps: [{ values: values(), opts: { settleError: refused("the thread is busy", "thread-busy") } }] },
  "another backend's thread": {
    record: { backend: "t3", worktreePath: undefined, branch: undefined },
    steps: [{ values: values({ project: "proj_1", instance: "claudeAgent", model: "opus" }), flags: { local: true } }],
  },
  "key retry replays": { steps: [{ values: values({ key: "k-next" }) }, { values: values({ key: "k-next" }) }] },
  "gone worktree made again": { record: (home) => ({ worktreePath: path.join(home, "gone") }), steps: [{ values: values(), flags: { "skip-lfs": true } }] },
  "gone worktree, dry run": { record: (home) => ({ worktreePath: path.join(home, "gone") }), steps: [{ values: values(), flags: DRY }] },
  "gone worktree that can't be made again, dry run": {
    record: (home) => ({ worktreePath: path.join(home, "gone") }),
    steps: [{ values: values(), flags: DRY, opts: { recreateError: refused("no repository has branch feature", "worktree-branch-gone") } }],
  },
  "another bot's thread": { steps: [{ values: values({ bot: OTHER_BOT_ID }) }] },
  "another bot's thread, dry run": { steps: [{ values: values({ bot: OTHER_BOT_ID }), flags: DRY }] },
  "--base without a new branch": { steps: [{ values: values({ base: "main" }) }] },
  "--base without a new branch, dry run": { steps: [{ values: values({ base: "main" }), flags: DRY }] },
  "no recorded branch, dry run": { record: { branch: undefined }, steps: [{ values: values(), flags: DRY }] },
  "--pr with --base": { steps: [{ values: values({ pr: "7", base: "main" }) }] },
  "missing --bot and --thread, dry run": { steps: [{ values: { title: "Next step", prompt: "Do the next step." }, flags: DRY }] },
  "missing prompt": { steps: [{ values: values({ prompt: undefined }) }] },
  "new branch with a gone worktree and no repository, dry run": {
    record: (home) => ({ worktreePath: path.join(home, "gone") }),
    steps: [{ values: values({ branch: "feature-2" }), flags: DRY, fx: { projects: [{ id: "proj_1", title: "App" }] } }],
  },
};

const GOLDEN = {
  "same branch: launch, then settle": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"worktree\"},\"review\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"reviewMethod\":\"explicit review prompt\",\"reviewWith\":\"Review the PR on instance antigravity, model gemini-4-neon, effort medium, with explicit review prompt: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).\",\"reason\":\"antigravity/gemini-4-neon (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats claudeAgent/opus (+30% slack, 0 running)\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"settledThreadId\":\"th_done\",\"settle\":{\"ok\":true,\"threadId\":\"th_done\",\"action\":\"settle\",\"settled\":true},\"reused\":{\"worktreePath\":\"<HOME>/wt\",\"branch\":\"feature\"}}",
    "order: [\"launch\",\"settle th_done\"]",
  ],
  "same branch, dry run": [
    "{\"ok\":true,\"dryRun\":true,\"backend\":\"golden-next\",\"title\":\"CoreBot · Next step\",\"projectId\":\"proj_1\",\"project\":{\"id\":\"proj_1\",\"title\":\"App\",\"workspaceRoot\":\"<HOME>/repo\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"flag\",\"model\":\"opus\",\"modelSelection\":{\"instanceId\":\"claudeAgent\",\"model\":\"opus\"},\"workspaceStrategy\":{\"type\":\"worktree\"},\"worktree\":{\"action\":\"use-existing\",\"reused\":true,\"path\":\"<HOME>/wt\",\"branch\":\"feature\"},\"branch\":\"feature\",\"pauseThresholds\":{\"session\":10,\"weekly\":2,\"from\":{\"session\":\"default\",\"weekly\":\"default\"}},\"review\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"reviewMethod\":\"explicit review prompt\",\"reviewWith\":\"Review the PR on instance antigravity, model gemini-4-neon, effort medium, with explicit review prompt: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).\",\"reason\":\"antigravity/gemini-4-neon (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats claudeAgent/opus (+30% slack, 0 running)\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"wouldSettle\":{\"threadId\":\"th_done\",\"when\":\"after-launch\"},\"reused\":{\"worktreePath\":\"<HOME>/wt\",\"branch\":\"feature\"}}",
    "order: [\"launch (dry)\"]",
  ],
  "new branch: settle, then launch a prepared worktree": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"worktree\"},\"review\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"reviewMethod\":\"explicit review prompt\",\"reviewWith\":\"Review the PR on instance antigravity, model gemini-4-neon, effort medium, with explicit review prompt: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).\",\"reason\":\"antigravity/gemini-4-neon (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats claudeAgent/opus (+30% slack, 0 running)\"},\"checkout\":{\"branch\":\"feature-2\",\"base\":\"main\",\"baseSha\":\"b1\",\"headSha\":\"h1\",\"fastForwarded\":false},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"settledThreadId\":\"th_done\",\"settle\":{\"ok\":true,\"threadId\":\"th_done\",\"action\":\"settle\",\"settled\":true},\"reused\":{\"from\":\"<HOME>/wt\",\"branch\":\"feature-2\",\"newBranch\":true}}",
    "order: [\"settle th_done\",\"launch\"]",
  ],
  "new branch, dry run": [
    "{\"ok\":true,\"dryRun\":true,\"backend\":\"golden-next\",\"title\":\"CoreBot · Next step\",\"projectId\":\"proj_1\",\"project\":{\"id\":\"proj_1\",\"title\":\"App\",\"workspaceRoot\":\"<HOME>/repo\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"flag\",\"model\":\"opus\",\"modelSelection\":{\"instanceId\":\"claudeAgent\",\"model\":\"opus\"},\"workspaceStrategy\":{\"type\":\"worktree\"},\"worktree\":{\"action\":\"create\",\"reused\":false,\"path\":\"<HOME>/wt-1\",\"branch\":\"feature-2\",\"base\":\"main\",\"baseSha\":\"b1\",\"fastForwarded\":false,\"note\":\"released th_done\"},\"branch\":\"feature-2\",\"pauseThresholds\":{\"session\":10,\"weekly\":2,\"from\":{\"session\":\"default\",\"weekly\":\"default\"}},\"review\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"reviewMethod\":\"explicit review prompt\",\"reviewWith\":\"Review the PR on instance antigravity, model gemini-4-neon, effort medium, with explicit review prompt: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).\",\"reason\":\"antigravity/gemini-4-neon (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats claudeAgent/opus (+30% slack, 0 running)\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"wouldSettle\":{\"threadId\":\"th_done\",\"when\":\"before-launch\"},\"reused\":{\"from\":\"<HOME>/wt\",\"branch\":\"feature-2\",\"newBranch\":true}}",
    "order: [\"launch (dry)\"]",
  ],
  "new branch under the floor: held, nothing settled": [
    "{\"ok\":true,\"held\":true,\"holdId\":\"<HOLD>\",\"bot\":\"<BOT>\",\"title\":\"CoreBot · Next step\",\"instance\":\"claudeAgent\",\"model\":\"opus\",\"reason\":\"Held: claudeAgent/opus under usage floor (five_hour 5% < 10% (resets <TIME>)); expected start <TIME>\",\"blockedBy\":[{\"instance\":\"claudeAgent\",\"model\":\"opus\",\"windowId\":\"five_hour\",\"label\":\"five_hour\",\"percentLeft\":5,\"floor\":10,\"resetsAt\":\"<TIME>\"}],\"expectedStartAt\":\"<TIME>\",\"settledThreadId\":null,\"reused\":{\"from\":\"<HOME>/wt\",\"branch\":\"feature-2\",\"newBranch\":true}}",
    "order: []",
  ],
  "new branch, auto pick: picked, settled, launched": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"worktree\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"auto\",\"model\":\"opus\",\"effort\":\"medium\",\"reason\":\"claudeAgent/opus (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats antigravity/gemini-4-neon (medium) (+30% slack, 0 running)\",\"pick\":{\"difficulty\":3,\"instance\":\"claudeAgent\",\"model\":\"opus\",\"effort\":\"medium\",\"reason\":\"claudeAgent/opus (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats antigravity/gemini-4-neon (medium) (+30% slack, 0 running)\",\"workingThreads\":0,\"runnerUp\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"slack\":30,\"weeklyLeft\":80,\"expectedLeft\":50,\"sessionLeft\":80,\"workingThreads\":0}},\"review\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"reviewMethod\":\"explicit review prompt\",\"reviewWith\":\"Review the PR on instance antigravity, model gemini-4-neon, effort medium, with explicit review prompt: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).\",\"reason\":\"antigravity/gemini-4-neon (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats claudeAgent/opus (+30% slack, 0 running)\"},\"checkout\":{\"branch\":\"feature-2\",\"base\":\"main\",\"baseSha\":\"b1\",\"headSha\":\"h1\",\"fastForwarded\":false},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"settledThreadId\":\"th_done\",\"settle\":{\"ok\":true,\"threadId\":\"th_done\",\"action\":\"settle\",\"settled\":true},\"reused\":{\"from\":\"<HOME>/wt\",\"branch\":\"feature-2\",\"newBranch\":true}}",
    "order: [\"settle th_done\",\"launch\"]",
  ],
  "new branch, launch refused after the settle": [
    "{\"ok\":false,\"error\":\"the backend refused the thread. grokbot-dispatcher had prepared worktree <HOME>/wt-1 on branch feature-2 and kept it; to launch into it, retry with: --worktree --worktree-path <HOME>/wt-1 --branch feature-2 (thread th_done was settled before the launch)\",\"code\":\"launch-invalid\",\"worktreePath\":\"<HOME>/wt-1\",\"branch\":\"feature-2\",\"retry\":\"--worktree --worktree-path <HOME>/wt-1 --branch feature-2\"}",
    "order: [\"settle th_done\",\"launch\"]",
  ],
  "settle refused after the launch": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"worktree\"},\"review\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"reviewMethod\":\"explicit review prompt\",\"reviewWith\":\"Review the PR on instance antigravity, model gemini-4-neon, effort medium, with explicit review prompt: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).\",\"reason\":\"antigravity/gemini-4-neon (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats claudeAgent/opus (+30% slack, 0 running)\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"settledThreadId\":null,\"reused\":{\"worktreePath\":\"<HOME>/wt\",\"branch\":\"feature\"},\"warnings\":[\"launched, but thread th_done could not be settled: the thread is busy\"]}",
    "order: [\"launch\",\"settle th_done\"]",
  ],
  "another backend's thread": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"local\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"settledThreadId\":\"th_done\",\"settle\":{\"ok\":true,\"threadId\":\"th_done\",\"action\":\"settle\",\"settled\":true},\"warnings\":[\"thread th_done ran on the t3 backend and the next one launches on golden-next: its project, instance and model were not reused\"]}",
    "order: [\"launch\",\"settle th_done\"]",
  ],
  "key retry replays": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"worktree\"},\"review\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"reviewMethod\":\"explicit review prompt\",\"reviewWith\":\"Review the PR on instance antigravity, model gemini-4-neon, effort medium, with explicit review prompt: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).\",\"reason\":\"antigravity/gemini-4-neon (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats claudeAgent/opus (+30% slack, 0 running)\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"settledThreadId\":\"th_done\",\"settle\":{\"ok\":true,\"threadId\":\"th_done\",\"action\":\"settle\",\"settled\":true},\"reused\":{\"worktreePath\":\"<HOME>/wt\",\"branch\":\"feature\"}}",
    "order: [\"launch\",\"settle th_done\"]",
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"worktree\"},\"review\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"reviewMethod\":\"explicit review prompt\",\"reviewWith\":\"Review the PR on instance antigravity, model gemini-4-neon, effort medium, with explicit review prompt: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).\",\"reason\":\"antigravity/gemini-4-neon (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats claudeAgent/opus (+30% slack, 0 running)\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"replayed\":true,\"settledThreadId\":\"th_done\",\"settle\":{\"ok\":true,\"threadId\":\"th_done\",\"action\":\"settle\",\"settled\":true},\"reused\":{\"worktreePath\":\"<HOME>/wt\",\"branch\":\"feature\"}}",
    "order: [\"settle th_done\"]",
  ],
  "gone worktree made again": [
    "{\"ok\":true,\"threadId\":\"th_1\",\"resumed\":false,\"projectId\":\"proj_1\",\"workspaceStrategy\":{\"type\":\"worktree\"},\"review\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"reviewMethod\":\"explicit review prompt\",\"reviewWith\":\"Review the PR on instance antigravity, model gemini-4-neon, effort medium, with explicit review prompt: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).\",\"reason\":\"antigravity/gemini-4-neon (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats claudeAgent/opus (+30% slack, 0 running)\"},\"skipLfs\":true,\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"settledThreadId\":\"th_done\",\"settle\":{\"ok\":true,\"threadId\":\"th_done\",\"action\":\"settle\",\"settled\":true},\"reused\":{\"worktreePath\":\"<HOME>/gone\",\"branch\":\"feature\"},\"worktreeRecreated\":{\"path\":\"<HOME>/gone\",\"branch\":\"feature\",\"from\":\"registered\",\"headSha\":\"h2\",\"repoPath\":\"<HOME>/repo\"}}",
    "order: [\"ensure gone\",\"launch\",\"settle th_done\"]",
  ],
  "gone worktree, dry run": [
    "{\"ok\":true,\"dryRun\":true,\"backend\":\"golden-next\",\"title\":\"CoreBot · Next step\",\"projectId\":\"proj_1\",\"project\":{\"id\":\"proj_1\",\"title\":\"App\",\"workspaceRoot\":\"<HOME>/repo\"},\"instance\":\"claudeAgent\",\"instanceFrom\":\"flag\",\"model\":\"opus\",\"modelSelection\":{\"instanceId\":\"claudeAgent\",\"model\":\"opus\"},\"workspaceStrategy\":{\"type\":\"worktree\"},\"worktree\":{\"action\":\"recreate\",\"reused\":true,\"path\":\"<HOME>/gone\",\"branch\":\"feature\",\"wouldRecreate\":{\"from\":\"registered\",\"repoPath\":\"<HOME>/repo\"}},\"branch\":\"feature\",\"pauseThresholds\":{\"session\":10,\"weekly\":2,\"from\":{\"session\":\"default\",\"weekly\":\"default\"}},\"review\":{\"instance\":\"antigravity\",\"model\":\"gemini-4-neon\",\"effort\":\"medium\",\"reviewMethod\":\"explicit review prompt\",\"reviewWith\":\"Review the PR on instance antigravity, model gemini-4-neon, effort medium, with explicit review prompt: in this thread if it runs on that instance and model, else as a task delegated to it (on T3: delegate_task with that instance, model and effort, leaving runtimeMode out so it runs in this thread's mode).\",\"reason\":\"antigravity/gemini-4-neon (medium): +30% weekly slack (80% left vs 50% expected), 80% session left (>= 15% floor), 0 running; beats claudeAgent/opus (+30% slack, 0 running)\"},\"runtimeMode\":\"auto\",\"runtimeFrom\":\"default\",\"wouldSettle\":{\"threadId\":\"th_done\",\"when\":\"after-launch\"},\"reused\":{\"worktreePath\":\"<HOME>/gone\",\"branch\":\"feature\"}}",
    "order: [\"ensure gone (dry)\",\"launch (dry)\"]",
  ],
  "gone worktree that can't be made again, dry run": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"no repository has branch feature\",\"code\":\"worktree-branch-gone\",\"hint\":\"Pass --worktree --repo-path <repo> --branch <name>.\",\"problems\":[{\"check\":\"worktree\",\"error\":\"no repository has branch feature\",\"fix\":\"Pass --worktree --repo-path <repo> --branch <name>.\",\"code\":\"worktree-branch-gone\"}],\"wouldSettle\":{\"threadId\":\"th_done\",\"when\":\"after-launch\"},\"reused\":{\"worktreePath\":\"<HOME>/gone\",\"branch\":\"feature\"}}",
    "order: [\"ensure gone (dry)\"]",
  ],
  "another bot's thread": [
    "{\"ok\":false,\"error\":\"Thread \\\"th_done\\\" is not one of this bot's threads\"}",
    "order: []",
  ],
  "another bot's thread, dry run": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"Thread \\\"th_done\\\" is not one of this bot's threads\\nlaunch requires --bot --project --instance --model --title (`project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out)\\nNo display name is kept for bot <OTHER_BOT> yet: pass --bot-name <name> (once; it is kept, and a later --bot-name renames the bot)\",\"problems\":[{\"check\":\"thread\",\"error\":\"Thread \\\"th_done\\\" is not one of this bot's threads\",\"fix\":\"Pass a thread id launched by bot <OTHER_BOT> (check \\\"threads --bot <OTHER_BOT>\\\").\"},{\"check\":\"required\",\"error\":\"launch requires --bot --project --instance --model --title (`project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out)\",\"fix\":\"Pass --project <value>, --instance <value>, --model <value>, or set a project default with `project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out.\"},{\"check\":\"bot-name\",\"error\":\"No display name is kept for bot <OTHER_BOT> yet: pass --bot-name <name> (once; it is kept, and a later --bot-name renames the bot)\",\"fix\":\"Pass --bot-name <your display name> (with --bot <OTHER_BOT>) so threads are titled with your name.\",\"code\":\"bot-name-missing\"}]}",
    "order: []",
  ],
  "--base without a new branch": [
    "{\"ok\":false,\"error\":\"--base needs a new --branch: the finished thread's branch is used as it is\"}",
    "order: []",
  ],
  "--base without a new branch, dry run": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"--base needs a new --branch: the finished thread's branch is used as it is\",\"hint\":\"Drop --base to stay on the finished thread's branch, or pass a new --branch <name>.\",\"problems\":[{\"check\":\"flags\",\"error\":\"--base needs a new --branch: the finished thread's branch is used as it is\",\"fix\":\"Drop --base to stay on the finished thread's branch, or pass a new --branch <name>.\"}],\"wouldSettle\":{\"threadId\":\"th_done\",\"when\":\"after-launch\"},\"reused\":{\"worktreePath\":\"<HOME>/wt\",\"branch\":\"feature\"}}",
    "order: [\"launch (dry)\"]",
  ],
  "no recorded branch, dry run": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"Thread th_done has no recorded branch: pass --branch <name> (or a workspace flag)\",\"hint\":\"Pass --branch <name>, or pass --local or --worktree --repo-path <repo>.\",\"problems\":[{\"check\":\"branch\",\"error\":\"Thread th_done has no recorded branch: pass --branch <name> (or a workspace flag)\",\"fix\":\"Pass --branch <name>, or pass --local or --worktree --repo-path <repo>.\"}],\"wouldSettle\":{\"threadId\":\"th_done\",\"when\":\"after-launch\"}}",
    "order: [\"launch (dry)\"]",
  ],
  "--pr with --base": [
    "{\"ok\":false,\"error\":\"use only one of --pr or --base: the pull request's head is the worktree's base (drop --base to start from #7's head)\"}",
    "order: []",
  ],
  "missing --bot and --thread, dry run": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"next requires --bot <id> and --thread <the finished thread's id>\\nlaunch requires --bot --project --instance --model --title (`project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out)\",\"problems\":[{\"check\":\"required\",\"error\":\"next requires --bot <id> and --thread <the finished thread's id>\",\"fix\":\"Pass both --bot <agent id> and --thread <finished thread id>.\"},{\"check\":\"required\",\"error\":\"launch requires --bot --project --instance --model --title (`project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out)\",\"fix\":\"Pass --bot <value>, --project <value>, --instance <value>, --model <value>, or set a project default with `project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out.\"}]}",
    "order: []",
  ],
  "missing prompt": [
    "{\"ok\":false,\"error\":\"next requires --title and --prompt or --prompt-file (the next thread's)\"}",
    "order: []",
  ],
  "new branch with a gone worktree and no repository, dry run": [
    "{\"ok\":false,\"dryRun\":true,\"error\":\"Thread th_done's worktree <HOME>/gone is gone and no repository it belongs to was found: pass --repo-path <repo>\\n--worktree needs --repo-path: the project \\\"proj_1\\\" has no folder the golden-next backend knows\",\"problems\":[{\"check\":\"worktree\",\"error\":\"Thread th_done's worktree <HOME>/gone is gone and no repository it belongs to was found: pass --repo-path <repo>\",\"fix\":\"Pass --repo-path <repository folder>.\"},{\"check\":\"worktree\",\"error\":\"--worktree needs --repo-path: the project \\\"proj_1\\\" has no folder the golden-next backend knows\",\"fix\":\"Pass --repo-path <the repository's folder>.\",\"code\":\"worktree-missing\"}],\"wouldSettle\":{\"threadId\":\"th_done\",\"when\":\"before-launch\"}}",
    "order: []",
  ],
};

async function runScenario(name) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-next-golden-"));
  const scenario = SCENARIOS[name];
  const unregister = registerBackend(fake);
  try {
    return await withHome(home, async () => {
      process.env[BACKEND_ENV] = fake.name;
      mkdirSync(path.join(home, "repo"));
      writeFileSync(path.join(home, "notes.txt"), "notes\n");
      gitRepo(path.join(home, "wt"), "feature");
      setBotName(BOT_ID, "CoreBot");
      const record = typeof scenario.record === "function" ? scenario.record(home) : (scenario.record ?? {});
      upsertThread(doneRecord(home, record));
      const out = [];
      for (const step of scenario.steps) {
        const order = [];
        // Each launch the backend is asked for, noted where it comes among the faked calls.
        const launched = [];
        launched.push = (spec) => (order.push(`launch${spec.dryRun ? " (dry)" : ""}`), Array.prototype.push.call(launched, spec));
        fx = { ...freshFx(home), launched, ...(step.fx ?? {}) };
        const parsed = { values: step.values, flags: step.flags ?? {}, lists: step.lists ?? {} };
        const json = await printed(() => next(parsed, "next", { ...nextDeps(home, order, step.opts), ...(step.deps ?? {}) }));
        out.push(normalize(json, home), `order: ${normalize(JSON.stringify(order), home)}`);
      }
      return out;
    });
  } finally {
    unregister();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("next golden JSON", () => {
  for (const name of Object.keys(SCENARIOS)) {
    it(`prints the recorded JSON: ${name}`, async () => {
      const out = await runScenario(name);
      if (process.env.GOLDEN_PRINT) process.stderr.write(`GOLDEN ${JSON.stringify(name)}: ${JSON.stringify(out)}\n`);
      assert.deepEqual(out, GOLDEN[name]);
    });
  }
});
