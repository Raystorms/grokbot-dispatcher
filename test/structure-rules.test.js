/**
 * The structure checks (test/structure-rules.js) on inputs built to break them: a cycle, an oversized file, a long
 * function in every form the scanner reads, a new ctx edge, a part read at creation, launch stages and delivery gates out of their order. test/structure.test.js runs the
 * same checks on the real tree, and tests the layer table itself.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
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
  linesInText,
  partsAssigned,
  sizeProblems,
  stringLiteralsIn,
} from "./structure-rules.js";
import { gateRegistryProblems } from "./structure-rules-gates.js";
import { stageRegistryProblems } from "./structure-rules-stages.js";
import { commandRegistryProblems, referenceCommands } from "./structure-rules-commands.js";
import { wakeKindProblems, wakeTableRows } from "./structure-rules-wake.js";

describe("structure rules: inputs built to break them", () => {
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

  it("flags an oversized file, a grown or shrunk ceiling, and a missing size note", () => {
    const note = "// Over 400 lines: one state machine.\n";
    const big = { "lib/big.js": 500 };
    assert.deepEqual(sizeProblems([{ rel: "lib/ok.js", src: lines(400) }], { ceilings: {} }), []);
    assert.deepEqual(sizeProblems([{ rel: "lib/new.js", src: note + lines(400) }], { ceilings: {} }), [
      "lib/new.js: 401 lines, over 400; split it (a new file may not be over 400 lines)",
    ]);
    assert.deepEqual(sizeProblems([{ rel: "lib/big.js", src: note + lines(499) }], { ceilings: big }), []);
    assert.match(sizeProblems([{ rel: "lib/big.js", src: note + lines(500) }], { ceilings: big })[0], /grew to 501/);
    assert.match(sizeProblems([{ rel: "lib/big.js", src: note + lines(449) }], { ceilings: big })[0], /lower its ceiling from 500 to 450/);
    assert.match(sizeProblems([{ rel: "lib/big.js", src: lines(300) }], { ceilings: big })[0], /no longer over 400/);
    assert.match(sizeProblems([], { ceilings: big })[0], /is gone; take it off the list/);
    // Strict: a file at its ceiling still needs the note, in its first 20 lines; nothing excuses one without it.
    const noNote = 'lib/big.js: 500 lines with no "Over 400 lines: …" note in its first 20 lines';
    assert.deepEqual(sizeProblems([{ rel: "lib/big.js", src: lines(500) }], { ceilings: big }), [noNote]);
    assert.deepEqual(sizeProblems([{ rel: "lib/big.js", src: lines(20) + note + lines(479) }], { ceilings: big }), [noNote]);
    assert.deepEqual(sizeProblems([{ rel: "lib/big.js", src: lines(19) + note + lines(480) }], { ceilings: big }), []);
    assert.deepEqual(sizeProblems([{ rel: "lib/big.js", src: lines(500) }], { ceilings: big, noNote: ["lib/big.js"] }), [noNote]);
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

  it("reads past escaped newlines, regexes after comments, `a++ / 2`, object-returning arrows and getters", () => {
    const body = (n) => Array.from({ length: n }, () => "  x();");
    const measured = (head, tail = "}") => functionsIn([head, ...body(160), tail].join("\n"));
    // A template continued with a backslash at a line's end: the lines after still line up.
    const cont = ["export function help() {", "  const t = `line \\", "more`;", ...body(160), "}"].join("\n");
    assert.deepEqual(functionsIn(cont), [{ name: "help", line: 1, lines: 164 }]);
    assert.deepEqual(linesInText("a = 'x\\\ny';\nb();\n"), [false, true, false, false]);
    // A regex on the line after a comment, holding a backtick; division after `a++`.
    const re = ["export function f() {", "  // c", "  /`/.test(s);", "  const h = a++ / 2; const q = '`';", ...body(160), "}"].join("\n");
    assert.deepEqual(functionsIn(re), [{ name: "f", line: 1, lines: 165 }]);
    assert.deepEqual(measured("export const f = (a) => ({", "});"), [{ name: "f", line: 1, lines: 162 }]);
    assert.deepEqual(functionsIn(["class A {", "  get big() {", ...body(160).map((l) => `  ${l}`), "  }", "}"].join("\n")), [{ name: "big", line: 2, lines: 162 }]);
    assert.deepEqual(functionsIn(["const m = {", "  get(key) {", "    return key;", "  },", "};"].join("\n")), [{ name: "get", line: 2, lines: 3 }]);
  });

  it("measures functions assigned to a name or member and methods with an arrow default, and reads a regex after `if (…)`", () => {
    const body = (n, pad = "  ") => Array.from({ length: n }, () => `${pad}x();`);
    assert.deepEqual(functionsIn(["ws.onmessage = (event) => {", ...body(160), "};"].join("\n")), [{ name: "ws.onmessage", line: 1, lines: 162 }]);
    assert.deepEqual(functionsIn(["flush = async () => {", ...body(160), "};"].join("\n")), [{ name: "flush", line: 1, lines: 162 }]);
    const withDefault = ["const o = {", "  run(a, cb = () => {}) {", ...body(160, "    "), "  },", "};"].join("\n");
    assert.deepEqual(functionsIn(withDefault), [{ name: "run", line: 2, lines: 162 }]);
    const ifRegex = ["export function f(raw) {", "  if (raw) /`/.test(raw);", ...body(160), "}"].join("\n");
    assert.deepEqual(functionsIn(ifRegex), [{ name: "f", line: 1, lines: 163 }]);
  });

  it("flags a new ctx edge, a dropped one, a part read at creation, and a node: import in the core", () => {
    const parts = ["delivery", "folds", "evaluate"];
    const factory = (...body) => ["export function createX(ctx) {", ...body, "}"].join("\n");
    const src = factory("  const { state, log } = ctx;", "  function go() {", "    const { folds } = ctx;", "    return ctx.delivery.deliver(folds);", "  }");
    const files = [{ rel: "lib/watcher/core/x.js", src }];
    assert.deepEqual(ctxEdgeProblems(files, parts, { "lib/watcher/core/x.js": ["delivery", "folds"] }), []);
    assert.deepEqual(ctxEdgeProblems(files, parts, { "lib/watcher/core/x.js": ["folds"] }), [
      "lib/watcher/core/x.js: reaches ctx.delivery, not in its row; add the edge on purpose",
    ]);
    assert.deepEqual(ctxEdgeProblems(files, parts, { "lib/watcher/core/x.js": ["delivery", "evaluate", "folds"] }), [
      "lib/watcher/core/x.js: no longer reaches ctx.evaluate; take it off its row",
    ]);
    // Only code counts: an edge named in a comment or a string is no edge.
    const commented = [{ rel: "lib/watcher/core/x.js", src: '// see ctx.delivery.deliver\n/* ctx.folds */\nlog("ctx.folds");\nctx.evaluate();\n' }];
    assert.deepEqual(ctxEdgeProblems(commented, parts, { "lib/watcher/core/x.js": ["evaluate"] }), []);

    const early = (name) => `x.js: createX reads ctx.${name} at creation, when it may not be assigned yet`;
    assert.deepEqual(earlyPartReads("x.js", src, parts), []);
    // Read at creation: destructured (on one line or several), through a member or a call, at any depth.
    const now = factory(
      "  const { log, delivery } = ctx;",
      "  const f = ctx.folds",
      "  const {",
      "    evaluate,",
      "  } = ctx;",
      "  if (ready) ctx.folds.reset();",
      "  const ids = ctx.delivery.list().map((x) => x.id);",
    );
    assert.deepEqual(earlyPartReads("x.js", now, parts), [early("folds"), early("folds"), early("delivery"), early("delivery"), early("evaluate")]);
    // Inside a callback that runs at once, or a function called where it is defined; in a ternary beside an arrow.
    const callbacks = factory(
      "  [a, b].forEach((t) => ctx.delivery.track(t));",
      "  items.map(function (x) { return ctx.folds.get(x); });",
      "  (() => {",
      "    ctx.evaluate();",
      "  })();",
      "  const g = ok ? () => 1 : ctx.folds;",
    );
    assert.deepEqual(earlyPartReads("x.js", callbacks, parts), [early("delivery"), early("folds"), early("evaluate"), early("folds")]);
    // A factory whose parameters run over lines is still checked.
    const wrapped = ["export function createX(", "  ctx,", "  { a, b },", ") {", "  const { delivery } = ctx;", "}"].join("\n");
    assert.deepEqual(earlyPartReads("x.js", wrapped, parts), [early("delivery")]);
    // Not at creation: inside a function, arrow, method or timer callback it defines (an arrow's body running on over
    // lines included), or the target of an assignment.
    const later = factory(
      "  const run = () => ctx.evaluate();",
      "  const other = (a) => {",
      "    return ctx.delivery.go(a);",
      "  };",
      "  const g = (x) =>",
      "    x",
      "      .map(ctx.folds.get);",
      "  setTimeout(() => ctx.folds.flush(), 10);",
      "  ctx.evaluate = () => go(); // ctx.delivery",
      "  function go() {",
      "    ctx.folds.reset();",
      "  }",
      "  return { open(id) { return ctx.folds.get(id); }, close: function () { ctx.delivery.stop(); } };",
    );
    assert.deepEqual(earlyPartReads("x.js", later, parts), []);
    // A helper that isn't a factory reads ctx when it is called, not at creation.
    assert.deepEqual(earlyPartReads("x.js", "export function nextStep(ctx) {\n  const { delivery } = ctx;\n}\n", parts), []);

    assert.deepEqual(partsAssigned("  ctx.delivery = createDelivery(ctx);\n    ctx.config = config;\n  ctx.evaluate = () => evaluate();\n"), ["delivery", "evaluate"]);
    assert.deepEqual(builtinsIn('import { a } from "./a.js";\n// import fs from "node:fs";\nimport fs from "node:fs";\nconst p = await import("path");\n'), ["node:fs", "path"]);
  });

  it("flags a doc naming a path or registry that is missing, one marked planned that now exists, and a layer table that drifted", () => {
    const tree = { "lib/a.js": ["export const REG = {};", "export function go() {}", "export { late as LATER };", ""].join("\n"), "lib/dir/x.txt": "" };
    const deps = {
      exists: (rel) => rel in tree || Object.keys(tree).some((k) => k.startsWith(rel)),
      readSource: (rel) => (/.js$/.test(rel) ? (tree[rel] ?? null) : null),
      allSources: Object.values(tree),
    };
    const check = (doc) => docNamesProblems(doc, deps);
    // Present: a file, a folder, an export, a pattern, prose that isn't a path.
    assert.deepEqual(check("`lib/a.js` `lib/a.js#REG` `lib/a.js#go` `lib/a.js#LATER` `lib/dir/` `lib/<name>/x.js` `lib/*.js` `npm test` `COMMAND`"), []);
    // Missing, or an export that isn't there.
    assert.deepEqual(check("`lib/gone.js`"), ["lib/gone.js: named, but not in the tree (mark it (planned) if a later PR adds it)"]);
    assert.deepEqual(check("`lib/a.js#NOPE`"), ["lib/a.js#NOPE: lib/a.js does not export NOPE"]);
    assert.deepEqual(check("`lib/gone.js#REG`"), ["lib/gone.js#REG: named, but not in the tree (mark it (planned) if a later PR adds it)"]);
    // Planned: fine while absent, a problem once it lands (the mark comes off).
    assert.deepEqual(check("`lib/gone.js` (planned) `lib/gone.js#REG` (planned) `lib/a.js#NOPE` (planned) `GATES` (planned)"), []);
    assert.deepEqual(check("`lib/a.js` (planned)"), ["lib/a.js: marked planned, but it is in the tree now; take the mark off"]);
    assert.deepEqual(check("`lib/a.js#REG` (planned)"), ["lib/a.js#REG: marked planned, but it is in the tree now; take the mark off"]);
    assert.deepEqual(check("`REG` (planned)"), ["REG: marked planned, but it is exported now; take the mark off"]);

    const layers = (rows) => ["## The layers", "", "| Layer | Folders |", "|---|---|", ...rows.map((r) => `| ${r} | x |`), "", "## Next", "| `other` | y |"].join("\n");
    assert.deepEqual(docLayerProblems(layers(["`a`", "`b`, `c`"]), ["a", "b", "c"]), []);
    assert.equal(docLayerProblems(layers(["`a`", "`c`, `b`"]), ["a", "b", "c"]).length, 1);
    assert.equal(docLayerProblems(layers(["`a`"]), ["a", "b"]).length, 1);
    assert.deepEqual(docLayerProblems("# nothing", ["a"]), ["no 'The layers' section"]);
  });

  it("flags a string or template that is a banned name, not a comment, a regex, an identifier or prose", () => {
    const src = [
      '// "codex" in a comment',
      "/** 'codex' in a",
      ' * block comment "codex" */',
      "const codexWindows = /codex/i.test(x);",
      'const a = inst === "Codex";',
      "const b = [' claudeAgent ', 'gemini'];",
      "const c = `codex`;",
      "const d = `${x}codex`;",
      "const e = 'a codex account', f = \"codexes\", g = `codex ${x}`;",
      "const h = `two",
      "lines`, i = 'codex';",
      'const j = `${"codex"}`, k = `x`',
      '"codex";',
      "/* c */",
      "'codex';",
      "const l = \"codex\"// c",
      "",
    ].join("\n");
    assert.deepEqual(stringLiteralsIn('const a = "x y"; // "z"\nf(`t${u}v`, /"w"/);\n').map((s) => s.text), ['"x y"', "`t${", "}v`"]);
    assert.deepEqual(bannedLiteralProblems([{ rel: "lib/x.js", src }], ["codex", "claudeAgent"]), [
      'lib/x.js:5: "Codex" is a banned name',
      "lib/x.js:6: ' claudeAgent ' is a banned name",
      "lib/x.js:7: `codex` is a banned name",
      "lib/x.js:8: }codex` is a banned name",
      "lib/x.js:9: `codex ${ is a banned name",
      "lib/x.js:11: 'codex' is a banned name",
      // Inside a `${…}`, after a template or a block comment that ends a line, and right before a comment.
      'lib/x.js:12: "codex" is a banned name',
      'lib/x.js:13: "codex" is a banned name',
      "lib/x.js:15: 'codex' is a banned name",
      'lib/x.js:16: "codex" is a banned name',
    ]);
    assert.deepEqual(bannedLiteralProblems([{ rel: "lib/x.js", src }], ["claude"]), []);
  });
});

describe("structure rules: the wake-kind registry on inputs built to break it", () => {
  const TABLE = [
    "Intro.",
    "",
    "| `status` | `reason` | Carries `result` | Re-sent (`input-only`) |",
    "| --- | --- | --- | --- |",
    "| `done` | `done` | yes | no |",
    "| `ask`, `ask-again` | `ask` | no | yes, unless it can't be |",
    "| `gone` | `gone` | no | no |",
    "",
    "| `status` | other |",
  ].join("\n");
  const kind = (o) => ({ status: "done", reason: "done", hint: () => "done: x", supersedesCompleted: false, completedStillSent: false, resend: "unread", capExempt: false, ...o });

  it("reads the wake table's rows", () => {
    assert.deepEqual(wakeTableRows(TABLE), [
      { statuses: ["done"], reason: "done", resent: "no" },
      { statuses: ["ask", "ask-again"], reason: "ask", resent: "yes, unless it can't be" },
      { statuses: ["gone"], reason: "gone", resent: "no" },
    ]);
    assert.deepEqual(wakeTableRows("no table"), []);
  });

  it("flags a missing field, a bad resend, a twin, a missing or wrong table row, a stale row and a stray file", () => {
    const done = kind();
    const ask = kind({ status: "ask", reason: "ask", resend: "input" });
    const askAgain = kind({ status: "ask-again", reason: "ask", resend: "input" });
    const gone = kind({ status: "gone", reason: "gone" });
    const files = (kinds) => kinds.map((k, i) => ({ rel: `lib/wake/kinds/k${i}.js`, kind: k }));
    const check = (kinds, extraFiles = []) => wakeKindProblems(kinds, { rows: wakeTableRows(TABLE), resendKinds: ["input", "unread", "never"], files: [...files(kinds), ...extraFiles] });
    assert.deepEqual(check([done, ask, askAgain, gone]), []);
    const { hint: _h, ...noHint } = done;
    const broken = [
      { ...noHint, supersedesCompleted: "no", reason: "" },
      kind({ status: "ask", reason: "ask", resend: "sometimes" }),
      askAgain,
      kind({ status: "ask-again", reason: "asked", resend: "unread" }),
      kind({ status: "new" }),
    ];
    assert.deepEqual(check(broken, [{ rel: "lib/wake/kinds/stray.js", kind: undefined }]), [
      "wake kind done: reason is missing or not a string",
      "wake kind done: hint is missing or not a function",
      "wake kind done: supersedesCompleted is missing or not a boolean",
      "wake kind done: the wake table gives reason done, the descriptor ",
      'wake kind ask: resend is "sometimes", not one of input, unread, never',
      `wake kind ask: the wake table says re-sent "yes, unless it can't be", the descriptor's resend is sometimes`,
      "wake kind ask-again: registered twice",
      "wake kind ask-again: the wake table gives reason ask, the descriptor asked",
      `wake kind ask-again: the wake table says re-sent "yes, unless it can't be", the descriptor's resend is unread`,
      "wake kind new: no row in the wake table in docs/reference.md",
      "the wake table lists gone, which has no wake kind",
      "lib/wake/kinds/stray.js: its `kind` is not a row in the registry",
    ]);
    // A registered kind that no file exports.
    const oneRow = wakeTableRows("| `status` | `reason` | x |\n| - | - | - |\n| `done` | `done` | no |");
    assert.deepEqual(wakeKindProblems([done], { rows: oneRow, resendKinds: ["unread"], files: [] }), [
      "wake kind done: comes from no file in lib/wake/kinds/",
    ]);
    // A status in two rows, the second one contradicting the first.
    const twoRows = wakeTableRows("| `status` | `reason` | x |\n| - | - | - |\n| `done` | `done` | no |\n| `done` | `other` | yes |");
    assert.deepEqual(wakeKindProblems([done], { rows: twoRows, resendKinds: ["unread"], files: [{ rel: "lib/wake/kinds/done.js", kind: done }] }), [
      "the wake table lists done in more than one row",
    ]);
  });

  it("flags launch stages out of their pinned order, without their fields, or without a file of their own", () => {
    const stage = (name, extra = {}) => ({ name, run: () => undefined, ...extra });
    const a = stage("a");
    const b = stage("b", { dryRun: () => undefined });
    const c = stage("c");
    const files = (stages) => stages.map((s) => ({ rel: `lib/cli/launch/stages/${s.name}.js`, stage: s }));
    const check = (stages, extraFiles = []) => stageRegistryProblems(stages, { order: ["a", "b", "c"], files: [...files(stages), ...extraFiles] });
    assert.deepEqual(check([a, b, c]), []);
    // Two stages swapped: the order is pinned.
    assert.deepEqual(check([a, c, b]), ["STAGES runs [a, c, b], the pinned order is [a, b, c]"]);
    // One left out, and one added.
    assert.deepEqual(check([a, b]), ["STAGES runs [a, b], the pinned order is [a, b, c]"]);
    assert.deepEqual(check([a, b, c, stage("d")]), ["STAGES runs [a, b, c, d], the pinned order is [a, b, c]"]);
    const broken = [stage("a", { run: "go" }), stage("b", { dryRun: true }), a];
    assert.deepEqual(check(broken, [{ rel: "lib/cli/launch/stages/stray.js", stage: undefined }]), [
      "STAGES runs [a, b, a], the pinned order is [a, b, c]",
      "launch stage a: run is missing or not a function",
      "launch stage b: dryRun is not a function",
      "launch stage a: registered twice",
      "lib/cli/launch/stages/stray.js: its `stage` is not a row in STAGES",
    ]);
    // A stage without a name, one in a file named for another, and a row no file exports.
    assert.deepEqual(
      stageRegistryProblems([stage(""), b, c], { order: ["", "b", "c"], files: [{ rel: "lib/cli/launch/stages/x.js", stage: b }, { rel: "lib/cli/launch/stages/c.js", stage: c }] }),
      [
        'STAGES runs ["", b, c], the pinned order is [, b, c]',
        'launch stage "": name is missing or not a string',
        "lib/cli/launch/stages/x.js: exports the stage b, not one named after the file",
        'launch stage "": comes from no file in lib/cli/launch/stages/',
      ],
    );
  });
  it("flags delivery gates out of their pinned order, without their fields, or without a file of their own", () => {
    const gate = (name, extra = {}) => ({ name, check: () => null, ...extra });
    const a = gate("a");
    const b = gate("b", { atSend: true });
    const c = gate("c");
    const files = (gates) => gates.map((g) => ({ rel: `lib/watcher/core/gates/${g.name}.js`, gate: g }));
    const check = (gates, extraFiles = []) => gateRegistryProblems(gates, { order: ["a", "b", "c"], files: [...files(gates), ...extraFiles] });
    assert.deepEqual(check([a, b, c]), []);
    // Two gates swapped: the order is pinned (the first that stops a wake wins).
    assert.deepEqual(check([b, a, c]), ["GATES asks [b, a, c], the pinned order is [a, b, c]"]);
    // One left out, and one added.
    assert.deepEqual(check([a, c]), ["GATES asks [a, c], the pinned order is [a, b, c]"]);
    assert.deepEqual(check([a, b, c, gate("d")]), ["GATES asks [a, b, c, d], the pinned order is [a, b, c]"]);
    const broken = [gate("a", { check: "no" }), gate("b", { atSend: "yes" }), a];
    assert.deepEqual(check(broken, [{ rel: "lib/watcher/core/gates/stray.js", gate: undefined }]), [
      "GATES asks [a, b, a], the pinned order is [a, b, c]",
      "delivery gate a: check is missing or not a function",
      "delivery gate b: atSend is not a boolean",
      "delivery gate a: registered twice",
      "lib/watcher/core/gates/stray.js: its `gate` is not a row in GATES",
    ]);
    // A gate without a name, one in a file named for another, and a row no file exports.
    assert.deepEqual(
      gateRegistryProblems([gate(""), b, c], { order: ["", "b", "c"], files: [{ rel: "lib/watcher/core/gates/x.js", gate: b }, { rel: "lib/watcher/core/gates/c.js", gate: c }] }),
      [
        'GATES asks ["", b, c], the pinned order is [, b, c]',
        'delivery gate "": name is missing or not a string',
        "lib/watcher/core/gates/x.js: exports the gate b, not one named after the file",
        'delivery gate "": comes from no file in lib/watcher/core/gates/',
      ],
    );
  });

  it("flags a command module without run or help, help missing from --help, a command without a reference heading, and a stray file", () => {
    const settle = { run: () => undefined, help: "settle | unsettle --bot <id>\n     Settles it." };
    const pick = { run: () => undefined, help: "pick (--difficulty <1-5>)" };
    const helpText = ["Commands:", "  settle | unsettle --bot <id>", "       Settles it.", "  pick (--difficulty <1-5>)", "", "Global."].join("\n");
    const reference = ["## Commands", "#### `settle` / `unsettle --bot <id>`", "### `pick`", "Not a heading: `usage`."].join("\n");
    const rows = [{ name: "settle", module: settle }, { name: "unsettle", module: settle }, { name: "pick", module: pick }];
    const files = [{ rel: "lib/cli/commands/settle.js", module: settle }, { rel: "lib/cli/commands/pick.js", module: pick }];
    assert.deepEqual([...referenceCommands(reference)], ["settle", "unsettle", "pick"]);
    assert.deepEqual(commandRegistryProblems(rows, { files, helpText, reference }), []);
    const usage = { run: "go", help: "usage" };
    const bare = { run: () => undefined };
    const broken = [...rows, { name: "usage", module: usage }, { name: "bare", module: bare }, { name: "gone", module: null }];
    assert.deepEqual(commandRegistryProblems(broken, { files: [...files, { rel: "lib/cli/commands/stray.js", module: {} }], helpText, reference }), [
      "command usage: no heading for it in docs/reference.md",
      "command usage: its module has no run function",
      "command usage: its help is in --help 0 times, not once",
      "command bare: no heading for it in docs/reference.md",
      "command bare: its module has no help",
      "command gone: its module did not load",
      "lib/cli/commands/stray.js: is not a row's module in COMMAND_MODULES",
    ]);
    // An entry twice in --help is as wrong as none.
    const twice = helpText.replace("\n\n", "\n  pick (--difficulty <1-5>)\n\n");
    assert.deepEqual(commandRegistryProblems(rows, { files, helpText: twice, reference }), ["command pick: its help is in --help 2 times, not once"]);
    // Whole entries are compared: one that only starts another's text is not in it, nor is one outside "Commands:".
    const longer = { run: () => undefined, help: "pick (--difficulty <1-5>)\n     More." };
    const asLonger = helpText.replace("  pick (--difficulty <1-5>)", "  pick (--difficulty <1-5>)\n       More.");
    assert.deepEqual(commandRegistryProblems([{ name: "pick", module: longer }], { files: [], helpText: asLonger, reference }), []);
    assert.deepEqual(commandRegistryProblems([{ name: "pick", module: pick }], { files: [], helpText: asLonger, reference }), ["command pick: its help is in --help 0 times, not once"]);
    const inNotes = helpText.replace("  pick (--difficulty <1-5>)\n", "") + "\n  pick (--difficulty <1-5>)";
    assert.deepEqual(commandRegistryProblems([{ name: "pick", module: pick }], { files: [], helpText: inNotes, reference }), ["command pick: its help is in --help 0 times, not once"]);
    // A command file that fails to load is named, not dropped.
    assert.deepEqual(commandRegistryProblems(rows, { files: [...files, { rel: "lib/cli/commands/broken.js", module: null }], helpText, reference }), ["lib/cli/commands/broken.js: did not load"]);
  });
});
