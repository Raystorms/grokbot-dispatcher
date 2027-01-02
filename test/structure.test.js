/**
 * The code's structure, held as tables: the layers and the few edges that break them today, import cycles, file and
 * function sizes, and which parts of the watcher core reach which others through ctx. Every baseline here is a
 * ratchet: an entry that no longer applies fails until it is taken off, and a size that went down fails until its
 * ceiling comes down with it, so each list only gets shorter. The checks themselves are pure functions in
 * test/structure-rules.js, fed inputs built to break them in test/structure-rules.test.js; the end of this file does
 * the same for the layer table.
 *
 * docs/EXTENDING.md is held to the tree too: what it names exists (or is marked planned) and its layer table is this one.
 * The wake-kind registry (lib/wake/kinds/) is held to its contract, its files and the wake table in docs/reference.md,
 * the launch stages (lib/cli/launch/stages/) and the delivery gates (lib/watcher/core/gates/) to their pinned order
 * and their files, the launch stages also to the runners that run them (launch, its dry run and next), which load
 * no stage file of their own, and the command registry (lib/cli/commands/) to the command contract, the --help
 * and the headings in docs/reference.md.
 *
 * To add a check (a registry's rows, a pinned order, a banned literal), write it in test/structure-rules.js so it
 * returns a list of problems, add its table here with one `it` on the real tree, and one `it` in
 * test/structure-rules.test.js on an input that breaks it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PROVIDERS } from "../lib/usage/providers.js";
import { KINDS } from "../lib/wake/kinds/index.js";
import { STAGES } from "../lib/cli/launch/stages/index.js";
import { GATES } from "../lib/watcher/core/gates/index.js";
import { GUARDS } from "../lib/harness/guards/index.js";
import { COMMAND_MODULES } from "../lib/cli/commands/index.js";
import { commandHelp } from "../lib/cli/help.js";
import { dynamicImportsIn, loadsIn } from "./import-scan.js";
import {
  bannedLiteralProblems,
  builtinsIn,
  ctxEdgeProblems,
  cycleProblems,
  cyclesIn,
  docLayerProblems,
  docNamesProblems,
  earlyPartReads,
  functionProblems,
  functionsIn,
  layerProblems,
  partsAssigned,
  sizeProblems,
  unplacedFiles,
} from "./structure-rules.js";
import { gateRegistryProblems } from "./structure-rules-gates.js";
import { stage as nextResolve } from "../lib/cli/next/resolve.js";
import { stageRegistryProblems, stageRunnerProblems } from "./structure-rules-stages.js";
import { commandRegistryProblems } from "./structure-rules-commands.js";
import { wakeKindProblems, wakeTableRows } from "./structure-rules-wake.js";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Every .js and .mjs file under bin, lib and scripts, as repo-relative paths. */
function codeFiles() {
  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (/\.m?js$/.test(e.name)) files.push(rel);
    }
  };
  for (const dir of ["bin", "lib", "scripts"]) walk(dir);
  return files.sort();
}

const FILES = codeFiles().map((rel) => ({ rel, src: readFileSync(path.join(root, rel), "utf8") }));

/** Static and dynamic import edges between the files, `{ from, to }`. */
const EDGES = FILES.flatMap(({ rel, src }) =>
  [...new Set([...loadsIn(src, rel, { dynamic: false }), ...dynamicImportsIn(src, rel).map((i) => i.from)])].map((to) => ({ from: rel, to })),
);

const under = (dir) => (rel) => rel.startsWith(dir);

/**
 * The layers, lowest first. A file is in the first row whose `match` takes it, and may import its own rank and below;
 * `mayUse` names a higher layer a row may still use. Same-rank folders may import each other (a cycle is caught
 * below).
 */
const LAYERS = [
  {
    name: "leaf",
    rank: 0,
    match: (rel) => /^lib\/[^/]+\.js$/.test(rel) || rel === "lib/backend/default.js" || rel === "lib/backend/errors.js",
  },
  { name: "wake", rank: 1, match: under("lib/wake/") },
  { name: "usage", rank: 1, match: under("lib/usage/") },
  { name: "state", rank: 2, match: under("lib/state/") },
  // The services. They reach a backend only through its contract (lib/backend/index.js), which sits above them; the
  // tray is the watcher's tray icon, a service like the connectors, stats reads the machine, and compute is its queue for
  // heavy jobs.
  ...["worktree", "repo", "sessions", "notifiers", "tray", "stats", "compute", "harness"].map((name) => ({ name, rank: 3, match: under(`lib/${name}/`), mayUse: ["backend contract"] })),
  { name: "backend", rank: 4, match: (rel) => /^lib\/backend\/[^/]+\//.test(rel) },
  // The contract registers every backend, so it sits above them (builtins.js: each built-in one's descriptor, which
  // loads it); status.js is its health read for doctor and setup.
  { name: "backend contract", rank: 5, match: (rel) => ["lib/backend/index.js", "lib/backend/builtins.js", "lib/backend/status.js"].includes(rel) },
  { name: "watcher/core", rank: 6, match: under("lib/watcher/core/") },
  { name: "watcher", rank: 7, match: under("lib/watcher/") },
  { name: "cli", rank: 8, match: under("lib/cli/") },
  { name: "setup-ui", rank: 8, match: under("lib/setup-ui/") },
  { name: "bin", rank: 9, match: (rel) => rel.startsWith("bin/") || rel.startsWith("scripts/") },
];

/** What code outside lib/backend/ may load from it: the contract and the leaves. */
const BACKEND_OPEN = ["lib/backend/index.js", "lib/backend/status.js", "lib/backend/default.js", "lib/backend/errors.js"];

/** Folders only one folder may load: the watcher core is the watcher's alone (the CLI and setup page sit above it too). */
const CLOSED = { "lib/watcher/core/": "lib/watcher/" };

/** Today's edges against the layer table: why each is there, and the plan PR that removes it ("none planned" if no PR does yet). */
const LAYER_EXCEPTIONS = {
  // The shared wake sender (CLI notify and the watcher) sits at lib/ but picks the connector. None planned.
  "lib/notify-send.js -> lib/notifiers/index.js": "wake sender picks its connector; none planned",
  // Installing a new head restarts the watcher (stopWatcher, ensureWatcherRunning). None planned.
  "lib/repo/sync.js -> lib/watcher/supervisor.js": "sync restarts the watcher; none planned",
  // The notify config validates each entry against its connector's declared setup. None planned.
  "lib/state/notify-config.js -> lib/notifiers/grokbot.js": "validates against the connector; none planned",
  "lib/state/notify-config.js -> lib/notifiers/http.js": "validates the webhook URL; none planned",
  "lib/state/notify-config.js -> lib/notifiers/index.js": "validates against the connector; none planned",
  // The pause policy and pick config read their defaults and settings from the stores. None planned.
  "lib/usage/pause/policy.js -> lib/state/notify-state-store.js": "reads the pause state; none planned",
  "lib/usage/pause/policy.js -> lib/state/settings.js": "reads pause defaults; none planned",
  "lib/usage/pick-config.js -> lib/state/settings.js": "reads pick settings; none planned",
};

/** Today's import cycles (static and dynamic), each with the plan PR that breaks it. None static; what is left of PR 4's is dynamic. */
const CYCLE_EXCEPTIONS = [
  // PR 4 moved failureFields (read, settle, batch used it) to lib/cli/failure.js, which broke the cycle through read and
  // settle. What is left: batch still runs commands, so it imports run-command (runCommand, preloadCommands, its default
  // deps), which loads the command table, which lazily loads batch. Needs batch's step runner and the command table passed in, not imported. None planned.
  ["lib/cli/commands/batch.js", "lib/cli/commands/index.js", "lib/cli/run-command.js"],
];

/**
 * Files over 400 lines, at their length now: each may only get shorter, and each says why it is kept whole in an
 * "Over 400 lines: …" note in its first 20 lines (no file is excused from the note). A file not here may not go over
 * 400 lines.
 */
const FILE_CEILINGS = {
  "lib/backend/claude/control.js": 435,
  "lib/backend/codex/live.js": 568,
  "lib/backend/codex/session-ops.js": 526,
  "lib/backend/t3/backend.js": 464,
  "lib/backend/t3/renew.js": 511,
  "lib/cli/launch/check.js": 452,
  "lib/setup-ui/actions.js": 452,
  "lib/setup-ui/page-client.js": 1283,
  "lib/state/thread-store-migrate.js": 503,
  "lib/state/thread-store.js": 724,
  "lib/watcher/core/delivery.js": 530,
  "lib/watcher/core/finals.js": 418,
  "lib/watcher/core/groups.js": 556,
  "lib/watcher/core/holds-jobs.js": 450,
  "lib/watcher/core/index.js": 448,
  "lib/watcher/core/snapshot.js": 443,
  "lib/watcher/lane.js": 451,
  "lib/watcher/merge-watch.js": 511,
  "lib/watcher/supervisor.js": 475,
  "lib/worktree/git-runner.js": 608,
  "lib/worktree/plan.js": 445,
};

/** Functions over 150 lines today (`create*` factories aside), at their length now: each may only get shorter. */
const FUNCTION_CEILINGS = {
  "lib/backend/claude/remote-control.js#disconnectRemoteControl": 180,
  "lib/backend/codex/ws-socket.js#openSocketWebSocket": 164,
  "lib/cli/launch/check.js#checkLaunchFlags": 247,
  "lib/setup-ui/page-client.js#initStatusMode": 671,
  "lib/tray/index.js#startTray": 153,
  "lib/watcher/runtime.js#runWatcher": 308,
  "lib/worktree/prepare.js#runWorktreeCommand": 244, // PR 15
};

/**
 * The watcher core's coupling: for each core file, the parts it reaches through `ctx.<part>` (or takes off ctx by
 * destructuring). A part is what a factory assigns to ctx (`ctx.delivery = createDelivery(ctx)` in index.js,
 * `ctx.evaluate` and `ctx.afterFlight` in evaluate.js). A new edge needs no import, so it is added here on purpose.
 */
const CTX_EDGES = {
  "lib/watcher/core/cap.js": ["delivery", "folds"],
  // What a wake carries of a pool-held one (groups.js), and whether its thread still shows it.
  "lib/watcher/core/carried.js": ["delivery", "jobs"],
  // A claimed thread starts afresh: every part drops what it keeps for the bot that had it.
  "lib/watcher/core/claims.js": ["cap", "delivery", "finals", "folds", "groups", "jobs", "notices", "retire", "settle", "snapshot", "stepIn", "tasks", "waits", "woken", "worktreeStall"],
  "lib/watcher/core/constants.js": [],
  "lib/watcher/core/delivery.js": ["afterFlight", "cap", "evaluate", "finals", "folds", "groups", "jobs", "limits", "notices", "reads", "stepIn", "waits", "woken", "worktreeStall"],
  "lib/watcher/core/evaluate.js": ["afterFlight", "cap", "delivery", "evaluate", "finals", "folds", "groups", "jobs", "keepOpen", "limits", "notices", "pauses", "reads", "resends", "retire", "settle", "snapshot", "stepIn", "tasks", "waits", "woken", "worktreeStall"],
  "lib/watcher/core/finals.js": ["delivery", "folds", "groups", "jobs", "reads", "retire", "snapshot", "waits", "woken"],
  "lib/watcher/core/folds.js": [],
  // What the delivery gates read (each read made when a gate asks).
  "lib/watcher/core/gates/view.js": ["finals", "folds", "groups", "jobs", "notices", "stepIn", "tasks", "woken"],
  "lib/watcher/core/groups.js": ["delivery", "folds", "limits", "reads", "settle", "stepIn", "woken"],
  "lib/watcher/core/holds-jobs.js": ["delivery", "evaluate", "folds", "tasks"],
  "lib/watcher/core/holds-tasks.js": ["evaluate", "folds", "snapshot", "waits"],
  "lib/watcher/core/index.js": ["cap", "delivery", "evaluate", "finals", "folds", "groups", "jobs", "keepOpen", "limits", "notices", "pauses", "reads", "resends", "retire", "settle", "snapshot", "stepIn", "tasks", "waits", "woken", "worktreeStall"],
  "lib/watcher/core/keep-open.js": ["evaluate", "stepIn"],
  "lib/watcher/core/limit-arms.js": ["evaluate", "stepIn"],
  // Merges folded into a wake (a wake group's own wake carries its members').
  "lib/watcher/core/merge-fold.js": ["groups"],
  "lib/watcher/core/notices.js": ["limits"],
  // A nudged end rides in the thread's next wake (folds), and its failed rounds are forgotten (woken).
  "lib/watcher/core/nudges.js": ["folds", "woken"],
  "lib/watcher/core/planning.js": [],
  // The bot's `read`s (the read state): told a held end by one, it records it (delivery) with the folds it covers.
  "lib/watcher/core/reads.js": ["delivery", "folds", "woken"],
  "lib/watcher/core/resends.js": ["afterFlight", "cap", "delivery", "limits", "stepIn", "woken"],
  "lib/watcher/core/retire.js": ["finals", "groups", "keepOpen", "snapshot", "woken"],
  "lib/watcher/core/runs.js": [],
  // The send itself: a POST, or a dry run's log line (reaches no part).
  "lib/watcher/core/send.js": [],
  "lib/watcher/core/settle.js": ["delivery", "finals", "folds", "tasks"],
  "lib/watcher/core/snapshot.js": ["delivery", "evaluate", "finals", "folds", "limits", "pauses", "settle", "tasks"],
  "lib/watcher/core/stale.js": [],
  "lib/watcher/core/stall-worktree.js": ["delivery", "evaluate", "waits", "woken"],
  "lib/watcher/core/step-in.js": ["evaluate", "snapshot"],
  "lib/watcher/core/waits.js": ["tasks"],
  "lib/watcher/core/wake-blocks.js": ["folds"],
  "lib/watcher/core/woken.js": ["folds"],
};

/**
 * Provider names stay in the provider table: no string or template literal in lib/usage/ outside lib/usage/providers.js
 * is the name of one of its providers (an id or an alias, any case). Comments, and prose that mentions one, may.
 */
const PROVIDER_NAMES = PROVIDERS.flatMap((p) => [p.id, ...p.aliases]);
const PROVIDER_NAME_FILES = (rel) => rel.startsWith("lib/usage/") && rel !== "lib/usage/providers.js";

const CORE = FILES.filter((f) => f.rel.startsWith("lib/watcher/core/"));
const PARTS = CORE.flatMap((f) => partsAssigned(f.src));

describe("structure: the real tree", () => {
  it("scans what it guards (the scanners see known imports, functions and parts)", () => {
    assert.ok(EDGES.some((e) => e.from === "lib/cli/commands/index.js" && e.to === "lib/cli/commands/read.js"), "a dynamic import");
    assert.ok(EDGES.some((e) => e.from === "lib/repo/merge.js" && e.to === "lib/repo/merge-store.js"), "a static import");
    assert.ok(functionsIn(FILES.find((f) => f.rel === "lib/watcher/core/delivery.js").src).some((f) => f.name === "deliver"), "an inner function");
    for (const part of ["delivery", "evaluate", "afterFlight", "snapshot", "pauses"]) assert.ok(PARTS.includes(part), part);
  });

  it("places every file in a layer", () => {
    assert.deepEqual(unplacedFiles(FILES.map((f) => f.rel), LAYERS), []);
  });

  it("imports only down the layer table, with today's exceptions", () => {
    assert.deepEqual(layerProblems(EDGES, { layers: LAYERS, backendOpen: BACKEND_OPEN, closed: CLOSED, allowed: LAYER_EXCEPTIONS }), []);
  });

  it("has no import cycles, static or dynamic, beyond today's", () => {
    const graph = new Map(FILES.map((f) => [f.rel, new Set()]));
    for (const { from, to } of EDGES) graph.get(from).add(to);
    assert.deepEqual(cycleProblems(cyclesIn(graph), CYCLE_EXCEPTIONS), []);
  });

  it("keeps files under 400 lines, or at or under their ceiling", () => {
    assert.deepEqual(sizeProblems(FILES, { ceilings: FILE_CEILINGS }), []);
  });

  it("keeps functions under 150 lines, or at or under their ceiling", () => {
    assert.deepEqual(functionProblems(FILES, { ceilings: FUNCTION_CEILINGS }), []);
  });

  it("names a usage provider in a lib/usage/ literal only in the provider table", () => {
    const usage = FILES.filter((f) => PROVIDER_NAME_FILES(f.rel));
    assert.ok(usage.some((f) => f.rel === "lib/usage/windows.js") && PROVIDER_NAMES.includes("codex"), "the check covers the mapping and knows the providers");
    assert.deepEqual(bannedLiteralProblems(usage, PROVIDER_NAMES), []);
  });

  it("keeps lib/watcher/core/ free of node: built-ins", () => {
    assert.deepEqual(CORE.flatMap((f) => builtinsIn(f.src).map((b) => `${f.rel} loads ${b}`)), []);
  });

  it("reaches between core parts through ctx only along the edges listed", () => {
    assert.deepEqual(ctxEdgeProblems(CORE, PARTS, CTX_EDGES), []);
  });

  it("takes no core part off ctx while the factories run", () => {
    assert.deepEqual(CORE.flatMap((f) => earlyPartReads(f.rel, f.src, PARTS)), []);
  });
});

/** Every wake kind descriptor file (lib/wake/kinds/, all but the registry) and what it exports as `kind`. */
const KIND_FILES = await Promise.all(
  FILES.filter((f) => f.rel.startsWith("lib/wake/kinds/") && f.rel !== "lib/wake/kinds/index.js").map(async ({ rel }) => ({
    rel,
    kind: (await import(pathToFileURL(path.join(root, rel)).href)).kind,
  })),
);

describe("structure: the wake-kind registry", () => {
  const rows = wakeTableRows(readFileSync(path.join(root, "docs/reference.md"), "utf8"));

  it("reads the registry, its files and the wake table", () => {
    assert.ok(KINDS.some((k) => k.status === "approval-pending") && KIND_FILES.some((f) => f.rel === "lib/wake/kinds/completed.js"), "the registry and its files");
    assert.ok(rows.some((r) => r.statuses.includes("cancelled") && r.reason === "interrupted"), "the wake table");
  });

  it("gives every kind its contract fields, a file of its own and a row in the reference wake table", () => {
    assert.deepEqual(wakeKindProblems(KINDS, { rows, resendKinds: ["input", "unread", "never"], files: KIND_FILES }), []);
  });
});

/**
 * The launch stages in the order launch runs them (lib/cli/launch/stages/index.js). A stage moved, added or taken out
 * changes this list on purpose: a later stage may read what an earlier one patched into the context.
 */
const STAGE_ORDER = ["flags", "key", "usage-floor", "review", "worktree", "adopt", "saved-work", "thread", "record"];

/** Every launch stage file (lib/cli/launch/stages/, all but the registry) and what it exports as `stage`. */
const STAGE_FILES = await Promise.all(
  FILES.filter((f) => f.rel.startsWith("lib/cli/launch/stages/") && f.rel !== "lib/cli/launch/stages/index.js").map(async ({ rel }) => ({
    rel,
    stage: (await import(pathToFileURL(path.join(root, rel)).href)).stage,
  })),
);

describe("structure: the launch-stage registry", () => {
  it("reads the registry and its files", () => {
    assert.ok(STAGES.length > 0 && STAGE_FILES.some((f) => f.rel === "lib/cli/launch/stages/usage-floor.js"), "the registry and its files");
  });

  it("runs the stages in the pinned order, each with its contract fields and a file of its own", () => {
    assert.deepEqual(stageRegistryProblems(STAGES, { order: STAGE_ORDER, files: STAGE_FILES }), []);
  });

  it("is run by launch, its dry run and next, which load no stage file themselves (next adds only its resolve stage)", () => {
    const runners = ["lib/cli/commands/next.js", "lib/cli/launch/pipeline.js"];
    const extra = [{ rel: "lib/cli/next/resolve.js", stage: nextResolve }];
    assert.deepEqual(stageRunnerProblems(EDGES, { stages: STAGES, registry: "lib/cli/launch/stages/index.js", runners, extra }), []);
  });
});

/**
 * The delivery gates in the order deliver asks them (lib/watcher/core/gates/index.js). The first that stops a wake wins,
 * so a gate moved, added or taken out changes this list on purpose: a gate may assume every one before it let the wake
 * on (test/delivery-gates-golden.test.js holds what that order does through deliver).
 */
const GATE_ORDER = [
  "overdue-moved-on",
  "stale-thread",
  "settled-final",
  "settled",
  "request-gone",
  "duplicate",
  "stale-behind",
  "pending-work",
  "queued",
  "moved-on",
  "pause-pending",
  "jobs-ended",
  "taken-over",
  "snoozed",
  "checking",
  "bot-has-it",
  "jobs-held",
  "earlier-run-jobs",
  "absorbed",
];

/** The files in lib/watcher/core/gates/ that are not a gate: the registry and the view the gates read. */
const GATE_SUPPORT = ["lib/watcher/core/gates/index.js", "lib/watcher/core/gates/view.js"];

/** Every delivery gate file (lib/watcher/core/gates/, but the registry and the view) and what it exports as `gate`. */
const GATE_FILES = await Promise.all(
  FILES.filter((f) => f.rel.startsWith("lib/watcher/core/gates/") && !GATE_SUPPORT.includes(f.rel)).map(async ({ rel }) => ({
    rel,
    gate: (await import(pathToFileURL(path.join(root, rel)).href)).gate,
  })),
);

describe("structure: the delivery-gate registry", () => {
  it("reads the registry and its files", () => {
    assert.ok(GATES.length > 0 && GATE_FILES.some((f) => f.rel === "lib/watcher/core/gates/settled.js"), "the registry and its files");
  });

  it("asks the gates in the pinned order, each with its contract fields and a file of its own", () => {
    assert.deepEqual(gateRegistryProblems(GATES, { order: GATE_ORDER, files: GATE_FILES }), []);
  });
});

/** Every row of the command registry, with the module its loader resolves to (null when it fails to load). */
const COMMAND_ROWS = await Promise.all(
  Object.entries(COMMAND_MODULES).map(async ([name, load]) => ({ name, module: await load().catch(() => null) })),
);

/** Every command file (lib/cli/commands/, all but the registry) and its module (null when it fails to load). */
const COMMAND_FILES = await Promise.all(
  FILES.filter((f) => f.rel.startsWith("lib/cli/commands/") && f.rel !== "lib/cli/commands/index.js").map(async ({ rel }) => ({
    rel,
    module: await import(pathToFileURL(path.join(root, rel)).href).catch(() => null),
  })),
);

describe("structure: the command registry", () => {
  const reference = readFileSync(path.join(root, "docs/reference.md"), "utf8");

  it("reads the registry and its files", () => {
    assert.ok(COMMAND_ROWS.some((r) => r.name === "unsettle") && COMMAND_FILES.some((f) => f.rel === "lib/cli/commands/settle.js"), "the registry and its files");
  });

  it("loads every row's module, with run and help, its help in --help and its command in docs/reference.md", () => {
    assert.deepEqual(commandRegistryProblems(COMMAND_ROWS, { files: COMMAND_FILES, helpText: commandHelp(), reference }), []);
  });
});

describe("structure: the fleet-guard registry", () => {
  const files = FILES.filter((f) => f.rel.startsWith("lib/harness/guards/") && f.rel !== "lib/harness/guards/index.js");

  it("gives every guard its contract fields, a file of its own and a row in the guard table", () => {
    const harness = readFileSync(path.join(root, "docs/harness.md"), "utf8");
    assert.deepEqual(files.map((f) => path.basename(f.rel, ".js")).sort(), GUARDS.map((g) => g.id).sort());
    for (const g of GUARDS) {
      assert.deepEqual(Object.keys(g).sort(), ["about", "allow", "check", "id"], g.id);
      assert.ok(["self", "owner"].includes(g.allow) && typeof g.check === "function" && typeof g.about === "string", g.id);
      assert.ok(harness.includes(`| \`${g.id}\` |`), `${g.id} has a row in docs/harness.md`);
    }
  });
});

describe("structure: docs/EXTENDING.md", () => {
  const doc = readFileSync(path.join(root, "docs/EXTENDING.md"), "utf8");

  it("names only paths and registries that exist, or are marked planned", () => {
    const exists = (rel) => existsSync(path.join(root, rel));
    const readSource = (rel) => (/\.m?js$/.test(rel) && exists(rel) && statSync(path.join(root, rel)).isFile() ? readFileSync(path.join(root, rel), "utf8") : null);
    assert.deepEqual(docNamesProblems(doc, { exists, readSource, allSources: FILES.map((f) => f.src) }), []);
    // It does name some, so the check is not passing on an empty scan.
    assert.ok(doc.includes("`lib/cli/commands/index.js#COMMAND_MODULES`") && doc.includes("(planned)"), "the page names a registry and a planned one");
  });

  it("lists the layers of the table above, in order", () => {
    assert.deepEqual(docLayerProblems(doc, LAYERS.map((l) => l.name)), []);
  });
});

describe("structure: the layer table on edges built to break it", () => {
  it("flags a banned edge, a backend reaching another's folder, and a stale exception", () => {
    const check = (edges, allowed = {}) => layerProblems(edges, { layers: LAYERS, backendOpen: BACKEND_OPEN, closed: CLOSED, allowed });
    assert.deepEqual(check([{ from: "lib/state/x.js", to: "lib/cli/y.js" }]), ["lib/state/x.js -> lib/cli/y.js: state may not import cli"]);
    assert.deepEqual(check([{ from: "lib/wake/x.js", to: "lib/watcher/core/y.js" }]), ["lib/wake/x.js -> lib/watcher/core/y.js: wake may not import watcher/core"]);
    assert.match(check([{ from: "lib/backend/claude/x.js", to: "lib/backend/t3/y.js" }])[0], /backend claude may not load backend t3's folder/);
    assert.match(check([{ from: "lib/cli/x.js", to: "lib/backend/t3/y.js" }])[0], /only lib\/backend\/index\.js/);
    assert.match(check([{ from: "lib/repo/x.js", to: "lib/backend/t3/y.js" }])[0], /repo may not import backend/);
    // The watcher core is closed to all but the watcher, even to the layers above it.
    assert.deepEqual(check([{ from: "lib/cli/x.js", to: "lib/watcher/core/y.js" }]), ["lib/cli/x.js -> lib/watcher/core/y.js: only lib/watcher/ may load lib/watcher/core/"]);
    assert.deepEqual(check([{ from: "bin/x.mjs", to: "lib/watcher/core/y.js" }]), ["bin/x.mjs -> lib/watcher/core/y.js: only lib/watcher/ may load lib/watcher/core/"]);
    // Allowed: down the table, a service through the backend contract, a backend through the leaves.
    for (const [from, to] of [
      ["lib/watcher/core/x.js", "lib/wake/y.js"],
      ["lib/repo/x.js", "lib/backend/index.js"],
      ["lib/backend/codex/x.js", "lib/backend/default.js"],
      ["lib/cli/x.js", "lib/setup-ui/y.js"],
      ["lib/watcher/x.js", "lib/watcher/core/y.js"],
      ["bin/x.mjs", "lib/cli/y.js"],
    ]) {
      assert.deepEqual(check([{ from, to }]), [], `${from} -> ${to}`);
    }
    assert.deepEqual(check([{ from: "lib/state/x.js", to: "lib/cli/y.js" }], { "lib/state/x.js -> lib/cli/y.js": "test" }), []);
    assert.deepEqual(check([], { "lib/state/x.js -> lib/cli/y.js": "test" }), ["lib/state/x.js -> lib/cli/y.js: allowed, but no longer breaks the table; take it off the list"]);
    assert.deepEqual(unplacedFiles(["lib/newdir/x.js", "lib/x.js"], LAYERS), ["lib/newdir/x.js: in no layer"]);
  });
});
