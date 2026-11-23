/**
 * The code's structure, held as tables: the layers and the few edges that break them today, import cycles, file and
 * function sizes, and which parts of the watcher core reach which others through ctx. Every baseline here is a
 * ratchet: an entry that no longer applies fails until it is taken off, and a size that went down fails until its
 * ceiling comes down with it, so each list only gets shorter. The checks themselves are pure functions in
 * test/structure-rules.js; the second half of this file feeds them inputs built to break them.
 *
 * To add a check (a registry's rows, a pinned order, a banned literal), write it in test/structure-rules.js so it
 * returns a list of problems, add its table here, and give it one `it` on the real tree and one on an input that
 * breaks it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dynamicImportsIn, loadsIn } from "./import-scan.js";
import {
  builtinsIn,
  ctxEdgeProblems,
  cycleProblems,
  cyclesIn,
  earlyPartReads,
  functionProblems,
  functionsIn,
  layerProblems,
  partsAssigned,
  sizeProblems,
  unplacedFiles,
} from "./structure-rules.js";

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
  // tray is the watcher's tray icon, a service like the connectors.
  ...["worktree", "repo", "sessions", "notifiers", "tray"].map((name) => ({ name, rank: 3, match: under(`lib/${name}/`), mayUse: ["backend contract"] })),
  { name: "backend", rank: 4, match: (rel) => /^lib\/backend\/[^/]+\//.test(rel) },
  // The contract registers every backend, so it sits above them; status.js is its health read for doctor and setup.
  { name: "backend contract", rank: 5, match: (rel) => rel === "lib/backend/index.js" || rel === "lib/backend/status.js" },
  { name: "watcher/core", rank: 6, match: under("lib/watcher/core/") },
  { name: "watcher", rank: 7, match: under("lib/watcher/") },
  { name: "cli", rank: 8, match: under("lib/cli/") },
  { name: "setup-ui", rank: 8, match: under("lib/setup-ui/") },
  { name: "bin", rank: 9, match: (rel) => rel.startsWith("bin/") || rel.startsWith("scripts/") },
];

/** What code outside lib/backend/ may load from it: the contract and the leaves. */
const BACKEND_OPEN = ["lib/backend/index.js", "lib/backend/status.js", "lib/backend/default.js", "lib/backend/errors.js"];

/** Today's edges against the layer table: why each is there, and the plan PR that removes it ("none planned" if no PR does yet). */
const LAYER_EXCEPTIONS = {
  // The shared wake sender (CLI notify and the watcher) sits at lib/ but picks the connector. None planned.
  "lib/notify-send.js -> lib/notifiers/index.js": "wake sender picks its connector; none planned",
  // Installing a new head restarts the watcher (stopWatcher, ensureWatcherRunning). None planned.
  "lib/repo/sync.js -> lib/watcher/supervisor.js": "sync restarts the watcher; none planned",
  // isShellThreadSettled moves to lib/shell-thread.js.
  "lib/sessions/overview.js -> lib/watcher/core/planning.js": "isShellThreadSettled; PR 6",
  // The notify config validates each entry against its connector's declared setup. None planned.
  "lib/state/notify-config.js -> lib/notifiers/grokbot.js": "validates against the connector; none planned",
  "lib/state/notify-config.js -> lib/notifiers/http.js": "validates the webhook URL; none planned",
  "lib/state/notify-config.js -> lib/notifiers/index.js": "validates against the connector; none planned",
  // Generic path comparison (normalizePathNative, pathsEqual) moves to a leaf lib/fs-paths.js.
  "lib/state/session-registry.js -> lib/worktree/paths.js": "path helpers; PR 19",
  "lib/state/thread-store-migrate.js -> lib/worktree/paths.js": "path helpers; PR 19",
  "lib/state/thread-store.js -> lib/worktree/paths.js": "path helpers; PR 19",
  "lib/state/worktree-claims.js -> lib/worktree/paths.js": "path helpers; PR 19",
  "lib/state/worktree-options.js -> lib/worktree/paths.js": "path helpers; PR 19",
  // The pause controller, actions and schedulers are watcher-only and move to lib/watcher/core/pause/.
  "lib/usage/pause/actions.js -> lib/watcher/core/runs.js": "watcher-only pause code; PR 7",
  "lib/usage/pause/controller.js -> lib/watcher/core/planning.js": "watcher-only pause code; PR 6 and PR 7",
  "lib/usage/pause/controller.js -> lib/watcher/core/runs.js": "watcher-only pause code; PR 7",
  "lib/usage/pause/controller.js -> lib/watcher/core/constants.js": "watcher-only pause code; PR 7",
  "lib/usage/pause/controller.js -> lib/state/takeover-store.js": "watcher-only pause code; PR 7",
  "lib/usage/pause/schedulers.js -> lib/watcher/core/constants.js": "watcher-only pause code; PR 7",
  // The pause policy and pick config read their defaults and settings from the stores. None planned.
  "lib/usage/pause/policy.js -> lib/state/notify-state-store.js": "reads the pause state; none planned",
  "lib/usage/pause/policy.js -> lib/state/settings.js": "reads pause defaults; none planned",
  "lib/usage/pick-config.js -> lib/state/settings.js": "reads pick settings; none planned",
};

/** Today's import cycles (static and dynamic), each with the plan PR that breaks it. Empty after PRs 4 and 5. */
const CYCLE_EXCEPTIONS = [
  // PR 4: run-command loads the command table, which lazily loads read, settle and batch; they import run-command back
  // for failureFields, which moves to lib/cli/failure.js.
  ["lib/cli/commands/batch.js", "lib/cli/commands/index.js", "lib/cli/commands/read.js", "lib/cli/commands/settle.js", "lib/cli/run-command.js"],
  // PR 5: merge.js imports the CLI-merge claims; merge-queue.js imports the merge-method helpers and runSyncs back.
  ["lib/repo/merge-queue.js", "lib/repo/merge.js"],
];

/**
 * Files over 400 lines today, at their length now: each may only get shorter (PR 21 sweeps them). A file not here may
 * not go over 400 lines.
 */
const FILE_CEILINGS = {
  "lib/backend/claude/control.js": 439,
  "lib/backend/codex/live.js": 570,
  "lib/backend/codex/session-ops.js": 544,
  "lib/backend/index.js": 416,
  "lib/backend/t3/backend.js": 483,
  "lib/backend/t3/renew.js": 513,
  "lib/cli/commands/launch.js": 591,
  "lib/cli/commands/next.js": 432,
  "lib/cli/help.js": 415,
  "lib/cli/launch-check.js": 478,
  "lib/cli/launch-dry-run.js": 427,
  "lib/repo/merge-queue.js": 1253,
  "lib/setup-ui/actions.js": 450,
  "lib/setup-ui/page-client.js": 1283,
  "lib/setup-ui/server.js": 482,
  "lib/state/thread-store-migrate.js": 511,
  "lib/state/thread-store.js": 745,
  "lib/usage/pause/controller.js": 556,
  "lib/usage/pick.js": 513,
  "lib/watcher/core/delivery.js": 1098,
  "lib/watcher/core/finals.js": 436,
  "lib/watcher/core/groups.js": 562,
  "lib/watcher/core/holds-jobs.js": 456,
  "lib/watcher/core/index.js": 475,
  "lib/watcher/core/planning.js": 565,
  "lib/watcher/core/snapshot.js": 432,
  "lib/watcher/lane.js": 457,
  "lib/watcher/merge-watch.js": 524,
  "lib/watcher/supervisor.js": 475,
  "lib/worktree/git-runner.js": 613,
  "lib/worktree/plan.js": 488,
};

/** Of those, the ones without the "Over 400 lines: …" note in their first 20 lines (PR 21 adds it or splits them). */
const NO_SIZE_NOTE = [
  "lib/backend/claude/control.js",
  "lib/backend/index.js",
  "lib/backend/t3/backend.js",
  "lib/cli/commands/next.js",
  "lib/cli/help.js",
  "lib/cli/launch-check.js",
  "lib/cli/launch-dry-run.js",
  "lib/setup-ui/actions.js",
  "lib/setup-ui/page-client.js",
  "lib/setup-ui/server.js",
  "lib/usage/pause/controller.js",
  "lib/watcher/core/delivery.js",
  "lib/watcher/core/groups.js",
  "lib/watcher/core/index.js",
  "lib/watcher/core/snapshot.js",
  "lib/watcher/merge-watch.js",
  "lib/watcher/supervisor.js",
  "lib/worktree/git-runner.js",
  "lib/worktree/plan.js",
];

/** Functions over 150 lines today (`create*` factories aside), at their length now: each may only get shorter. */
const FUNCTION_CEILINGS = {
  "lib/backend/claude/remote-control.js#disconnectRemoteControl": 180,
  "lib/backend/codex/ws-socket.js#openSocketWebSocket": 164,
  "lib/cli/commands/launch.js#launch": 511, // PR 16
  "lib/cli/commands/next.js#run": 223, // PR 25
  "lib/cli/commands/notify.js#runNotifyCommand": 186, // PR 17
  "lib/cli/help.js#commandHelp": 387, // PR 24 (one template literal of help text)
  "lib/cli/launch-check.js#checkLaunchFlags": 247,
  "lib/cli/launch-dry-run.js#runLaunchDryRun": 352, // PR 25
  "lib/repo/merge-queue.js#advanceMerge": 193, // PR 18
  "lib/setup-ui/page-client.js#initStatusMode": 671,
  "lib/tray/index.js#startTray": 153,
  "lib/usage/pause/controller.js#plan": 256, // PR 14
  "lib/usage/pick.js#pickCandidate": 245,
  "lib/watcher/core/delivery.js#deliver": 628, // PRs 12 and 13
  "lib/watcher/core/delivery.js#settledNow": 168, // PR 12
  "lib/watcher/core/evaluate.js#evaluate": 159,
  "lib/watcher/runtime.js#runWatcher": 308,
  "lib/worktree/command.js#runWorktreeCommand": 283, // PR 15
};

/**
 * The watcher core's coupling: for each core file, the parts it reaches through `ctx.<part>` (or takes off ctx by
 * destructuring). A part is what a factory assigns to ctx (`ctx.delivery = createDelivery(ctx)` in index.js,
 * `ctx.evaluate` and `ctx.afterFlight` in evaluate.js). A new edge needs no import, so it is added here on purpose.
 */
const CTX_EDGES = {
  "lib/watcher/core/cap.js": ["delivery", "folds", "groups"],
  "lib/watcher/core/constants.js": [],
  "lib/watcher/core/delivery.js": ["afterFlight", "cap", "evaluate", "finals", "folds", "groups", "jobs", "limits", "notices", "stepIn", "tasks", "waits", "worktreeStall"],
  "lib/watcher/core/evaluate.js": ["afterFlight", "cap", "delivery", "evaluate", "finals", "folds", "groups", "jobs", "keepOpen", "limits", "notices", "pauses", "resends", "retire", "settle", "snapshot", "stepIn", "tasks", "waits", "worktreeStall"],
  "lib/watcher/core/finals.js": ["delivery", "folds", "groups", "jobs", "retire", "snapshot", "waits"],
  "lib/watcher/core/folds.js": [],
  "lib/watcher/core/groups.js": ["delivery", "folds", "jobs", "limits", "settle", "stepIn"],
  "lib/watcher/core/holds-jobs.js": ["delivery", "evaluate", "folds", "tasks"],
  "lib/watcher/core/holds-tasks.js": ["evaluate", "folds", "waits"],
  "lib/watcher/core/index.js": ["cap", "delivery", "evaluate", "finals", "folds", "groups", "jobs", "keepOpen", "limits", "notices", "pauses", "resends", "retire", "settle", "snapshot", "stepIn", "tasks", "waits", "worktreeStall"],
  "lib/watcher/core/keep-open.js": ["evaluate", "stepIn"],
  "lib/watcher/core/limit-arms.js": ["evaluate", "stepIn"],
  "lib/watcher/core/notices.js": ["limits"],
  "lib/watcher/core/planning.js": [],
  "lib/watcher/core/resends.js": ["afterFlight", "cap", "delivery", "limits", "stepIn"],
  "lib/watcher/core/retire.js": ["finals", "groups", "keepOpen", "snapshot"],
  "lib/watcher/core/runs.js": [],
  "lib/watcher/core/settle.js": ["delivery", "finals", "folds", "tasks"],
  "lib/watcher/core/snapshot.js": ["delivery", "evaluate", "finals", "folds", "limits", "pauses", "settle", "tasks"],
  "lib/watcher/core/stale.js": [],
  "lib/watcher/core/stall-worktree.js": ["delivery", "evaluate", "waits"],
  "lib/watcher/core/step-in.js": ["evaluate", "snapshot"],
  "lib/watcher/core/waits.js": ["tasks"],
  "lib/watcher/core/wake-blocks.js": ["folds"],
};

const CORE = FILES.filter((f) => f.rel.startsWith("lib/watcher/core/"));
const PARTS = CORE.flatMap((f) => partsAssigned(f.src));

describe("structure: the real tree", () => {
  it("scans what it guards (the scanners see known imports, functions and parts)", () => {
    assert.ok(EDGES.some((e) => e.from === "lib/cli/commands/index.js" && e.to === "lib/cli/commands/read.js"), "a dynamic import");
    assert.ok(EDGES.some((e) => e.from === "lib/repo/merge.js" && e.to === "lib/repo/merge-queue.js"), "a static import");
    assert.ok(functionsIn(FILES.find((f) => f.rel === "lib/watcher/core/delivery.js").src).some((f) => f.name === "deliver"), "an inner function");
    for (const part of ["delivery", "evaluate", "afterFlight", "snapshot", "pauses"]) assert.ok(PARTS.includes(part), part);
  });

  it("places every file in a layer", () => {
    assert.deepEqual(unplacedFiles(FILES.map((f) => f.rel), LAYERS), []);
  });

  it("imports only down the layer table, with today's exceptions", () => {
    assert.deepEqual(layerProblems(EDGES, { layers: LAYERS, backendOpen: BACKEND_OPEN, allowed: LAYER_EXCEPTIONS }), []);
  });

  it("has no import cycles, static or dynamic, beyond today's", () => {
    const graph = new Map(FILES.map((f) => [f.rel, new Set()]));
    for (const { from, to } of EDGES) graph.get(from).add(to);
    assert.deepEqual(cycleProblems(cyclesIn(graph), CYCLE_EXCEPTIONS), []);
  });

  it("keeps files under 400 lines, or at or under their ceiling", () => {
    assert.deepEqual(sizeProblems(FILES, { ceilings: FILE_CEILINGS, noNote: NO_SIZE_NOTE }), []);
  });

  it("keeps functions under 150 lines, or at or under their ceiling", () => {
    assert.deepEqual(functionProblems(FILES, { ceilings: FUNCTION_CEILINGS }), []);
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

describe("structure: inputs built to break it", () => {
  const lines = (n, line = "x;") => `${Array.from({ length: n }, () => line).join("\n")}\n`;

  it("finds a cycle, a self-import, and one that is gone", () => {
    const graph = new Map([
      ["a", new Set(["b"])],
      ["b", new Set(["c"])],
      ["c", new Set(["a"])],
      ["d", new Set(["d"])],
      ["e", new Set(["a"])],
    ]);
    assert.deepEqual(cyclesIn(graph), [["a", "b", "c"], ["d"]]);
    assert.deepEqual(cycleProblems(cyclesIn(graph), []), ["import cycle: a <-> b <-> c", "import cycle: d"]);
    assert.deepEqual(cycleProblems(cyclesIn(graph), [["c", "a", "b"], ["d"]]), []);
    assert.deepEqual(cycleProblems([], [["a", "b"]]), ["allowed cycle a <-> b is gone; take it off the list"]);
  });

  it("walks a long import chain without overflowing", () => {
    const graph = new Map(Array.from({ length: 50_000 }, (_, i) => [i, new Set(i < 49_999 ? [i + 1] : [0])]));
    assert.equal(cyclesIn(graph)[0].length, 50_000);
    // Two loops of numbered nodes: the result's sort takes nodes that aren't strings.
    const two = new Map([[1, [2]], [2, [1]], [3, [4]], [4, [3]]]);
    assert.deepEqual(cyclesIn(two).map((c) => c.length), [2, 2]);
  });

  it("flags a banned edge, a backend reaching another's folder, and a stale exception", () => {
    const check = (edges, allowed = {}) => layerProblems(edges, { layers: LAYERS, backendOpen: BACKEND_OPEN, allowed });
    assert.deepEqual(check([{ from: "lib/state/x.js", to: "lib/cli/y.js" }]), ["lib/state/x.js -> lib/cli/y.js: state may not import cli"]);
    assert.deepEqual(check([{ from: "lib/wake/x.js", to: "lib/watcher/core/y.js" }]), ["lib/wake/x.js -> lib/watcher/core/y.js: wake may not import watcher/core"]);
    assert.match(check([{ from: "lib/backend/claude/x.js", to: "lib/backend/t3/y.js" }])[0], /backend claude may not load backend t3's folder/);
    assert.match(check([{ from: "lib/cli/x.js", to: "lib/backend/t3/y.js" }])[0], /only lib\/backend\/index\.js/);
    assert.match(check([{ from: "lib/repo/x.js", to: "lib/backend/t3/y.js" }])[0], /repo may not import backend/);
    // Allowed: down the table, a service through the backend contract, a backend through the leaves.
    for (const [from, to] of [
      ["lib/watcher/core/x.js", "lib/wake/y.js"],
      ["lib/repo/x.js", "lib/backend/index.js"],
      ["lib/backend/codex/x.js", "lib/backend/default.js"],
      ["lib/cli/x.js", "lib/setup-ui/y.js"],
      ["bin/x.mjs", "lib/cli/y.js"],
    ]) {
      assert.deepEqual(check([{ from, to }]), [], `${from} -> ${to}`);
    }
    assert.deepEqual(check([{ from: "lib/state/x.js", to: "lib/cli/y.js" }], { "lib/state/x.js -> lib/cli/y.js": "test" }), []);
    assert.deepEqual(check([], { "lib/state/x.js -> lib/cli/y.js": "test" }), ["lib/state/x.js -> lib/cli/y.js: allowed, but no longer breaks the table; take it off the list"]);
    assert.deepEqual(unplacedFiles(["lib/newdir/x.js", "lib/x.js"], LAYERS), ["lib/newdir/x.js: in no layer"]);
  });

  it("flags an oversized file, a grown or shrunk ceiling, and a missing size note", () => {
    const note = "// Over 400 lines: one state machine.\n";
    assert.deepEqual(sizeProblems([{ rel: "lib/ok.js", src: lines(400) }], { ceilings: {}, noNote: [] }), []);
    assert.deepEqual(sizeProblems([{ rel: "lib/new.js", src: note + lines(400) }], { ceilings: {}, noNote: [] }), [
      "lib/new.js: 401 lines, over 400; split it (a new file may not be over 400 lines)",
    ]);
    assert.deepEqual(sizeProblems([{ rel: "lib/big.js", src: lines(500) }], { ceilings: { "lib/big.js": 500 }, noNote: [] }), [
      'lib/big.js: 500 lines with no "Over 400 lines: …" note in its first 20 lines',
    ]);
    assert.deepEqual(sizeProblems([{ rel: "lib/big.js", src: lines(500) }], { ceilings: { "lib/big.js": 500 }, noNote: ["lib/big.js"] }), []);
    assert.deepEqual(sizeProblems([{ rel: "lib/big.js", src: note + lines(499) }], { ceilings: { "lib/big.js": 500 }, noNote: [] }), []);
    assert.match(sizeProblems([{ rel: "lib/big.js", src: lines(501) }], { ceilings: { "lib/big.js": 500 }, noNote: ["lib/big.js"] })[0], /grew to 501/);
    assert.match(sizeProblems([{ rel: "lib/big.js", src: lines(450) }], { ceilings: { "lib/big.js": 500 }, noNote: ["lib/big.js"] })[0], /lower its ceiling from 500 to 450/);
    assert.match(sizeProblems([{ rel: "lib/big.js", src: lines(300) }], { ceilings: { "lib/big.js": 500 }, noNote: [] })[0], /no longer over 400/);
    assert.match(sizeProblems([{ rel: "lib/big.js", src: note + lines(499) }], { ceilings: { "lib/big.js": 500 }, noNote: ["lib/big.js"] })[0], /take it off the no-note list/);
  });

  it("finds long functions of every form, checks a factory's inner ones, and leaves the factory and callbacks alone", () => {
    const body = (n, indent = "    ") => lines(n, `${indent}x();`);
    const src = [
      "export function createThing(ctx) {",
      "  function inner() {",
      body(160).trimEnd(),
      "  }",
      "  const arrow = async (a) => {",
      body(10).trimEnd(),
      "  };",
      "  withLock(path, async () => {",
      body(200).trimEnd(),
      "  });",
      "  return {",
      "    method(a, b) {",
      body(151, "      ").trimEnd(),
      "    },",
      "    prop: (a) => {",
      body(5, "      ").trimEnd(),
      "    },",
      "  };",
      "}",
      "export async function multi(",
      "  a,",
      "  b,",
      ") {",
      body(3, "  ").trimEnd(),
      "}",
    ].join("\n");
    const found = Object.fromEntries(functionsIn(src).map((f) => [f.name, f.lines]));
    assert.deepEqual(found, { createThing: 540, inner: 162, arrow: 12, method: 153, prop: 7, multi: 8 });
    assert.deepEqual(functionProblems([{ rel: "lib/x.js", src }], { ceilings: {} }), [
      "lib/x.js#inner: 162 lines, over 150; split it",
      "lib/x.js#method: 153 lines, over 150; split it",
    ]);
    assert.deepEqual(functionProblems([{ rel: "lib/x.js", src }], { ceilings: { "lib/x.js#inner": 162, "lib/x.js#method": 153 } }), []);
    assert.match(functionProblems([{ rel: "lib/x.js", src }], { ceilings: { "lib/x.js#inner": 170, "lib/x.js#method": 153 } })[0], /lower its ceiling from 170 to 162/);
    assert.match(functionProblems([{ rel: "lib/x.js", src }], { ceilings: { "lib/x.js#inner": 162, "lib/x.js#method": 153, "lib/x.js#gone": 200 } })[0], /gone/);
  });

  it("measures a function holding a multi-line template, skips a `function () {` callback, and tells same-named ones apart", () => {
    // 160 lines of template text at no indent, each with a `${…}` holding a nested template and braces.
    const textLine = (i) => "text " + i + " ${a ? `x` : { b: 1 }.b} // not a comment";
    const tpl = ["export function help() {", "  return `", ...Array.from({ length: 160 }, (_, i) => textLine(i)), "`;", "}"];
    assert.deepEqual(functionsIn(tpl.join("\n")), [{ name: "help", line: 1, lines: 164 }]);
    const handler = ['byId("go").addEventListener("click", function () {', '  run("}");', "});"].join("\n");
    assert.deepEqual(functionsIn(handler), []);
    const big = (name) => [`  ${name}() {`, ...Array.from({ length: 151 }, () => "    x();"), "  },"];
    const twice = ["const a = {", ...big("open"), "};", "const b = {", ...big("open"), "};"].join("\n");
    assert.deepEqual(functionProblems([{ rel: "lib/x.js", src: twice }], { ceilings: {} }), [
      "lib/x.js#open: 153 lines, over 150; split it",
      "lib/x.js#open~2: 153 lines, over 150; split it",
    ]);
  });

  it("flags a new ctx edge, a dropped one, a part taken at creation, and a node: import in the core", () => {
    const parts = ["delivery", "folds", "evaluate"];
    const src = [
      "export function createX(ctx) {",
      "  const { state, log } = ctx;",
      "  function go() {",
      "    const { folds } = ctx;",
      "    return ctx.delivery.deliver(folds);",
      "  }",
      "}",
    ].join("\n");
    const files = [{ rel: "lib/watcher/core/x.js", src }];
    assert.deepEqual(ctxEdgeProblems(files, parts, { "lib/watcher/core/x.js": ["delivery", "folds"] }), []);
    assert.deepEqual(ctxEdgeProblems(files, parts, { "lib/watcher/core/x.js": ["folds"] }), [
      "lib/watcher/core/x.js: reaches ctx.delivery, not in its row; add the edge on purpose",
    ]);
    assert.deepEqual(ctxEdgeProblems(files, parts, { "lib/watcher/core/x.js": ["delivery", "evaluate", "folds"] }), [
      "lib/watcher/core/x.js: no longer reaches ctx.evaluate; take it off its row",
    ]);
    assert.deepEqual(earlyPartReads("x.js", src, parts), []);
    assert.deepEqual(earlyPartReads("x.js", "  const { log, delivery } = ctx;\n  const f = ctx.folds;\n", parts), [
      "x.js: takes ctx.delivery at creation, before it is assigned",
      "x.js: takes ctx.folds at creation, before it is assigned",
    ]);
    const early = ["  const deliver = ctx.delivery.deliver", "  ctx.folds.reset()", "  const later = () => ctx.evaluate();", "  ctx.evaluate = () => go(); // ctx.delivery"].join("\n");
    assert.deepEqual(earlyPartReads("x.js", early, parts), [
      "x.js: takes ctx.delivery at creation, before it is assigned",
      "x.js: takes ctx.folds at creation, before it is assigned",
    ]);
    // Only code counts: an edge named in a comment is no edge.
    const commented = [{ rel: "lib/watcher/core/x.js", src: "// see ctx.delivery.deliver\n/* ctx.folds */\nctx.evaluate();\n" }];
    assert.deepEqual(ctxEdgeProblems(commented, parts, { "lib/watcher/core/x.js": ["evaluate"] }), []);
    assert.deepEqual(partsAssigned("  ctx.delivery = createDelivery(ctx);\n    ctx.config = config;\n  ctx.evaluate = () => evaluate();\n"), ["delivery", "evaluate"]);
    assert.deepEqual(builtinsIn('import { a } from "./a.js";\n// import fs from "node:fs";\nimport fs from "node:fs";\nconst p = await import("path");\n'), ["node:fs", "path"]);
  });
});
