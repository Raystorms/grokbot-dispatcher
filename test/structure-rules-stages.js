/**
 * The launch-stage registry check test/structure.test.js runs (lib/cli/launch/stages/), as a pure function like the
 * others in test/structure-rules.js, kept apart so that file does not grow; test/structure-rules.test.js feeds it inputs
 * built to break it.
 */

/**
 * The launch stages (`stages`, the registry's rows) against the pinned order and their files. The registry runs the
 * stages named in `order`, in that order. Each stage has a non-empty string `name` no other has, a `run` function and,
 * if it has one, a `dryRun` function. `files` (`[{ rel, stage }]`, every stage file and what it exports as `stage`) each
 * export a stage that is a row and is named after the file (`<name>.js`), and every row comes from one of them.
 */
export function stageRegistryProblems(stages, { order, files }) {
  const out = [];
  const names = stages.map((s) => (typeof s?.name === "string" && s.name ? s.name : JSON.stringify(s?.name)));
  if (names.join(",") !== order.join(",")) out.push(`STAGES runs [${names.join(", ")}], the pinned order is [${order.join(", ")}]`);
  const seen = new Set();
  for (const [i, s] of stages.entries()) {
    const name = names[i];
    if (typeof s?.name !== "string" || !s.name) out.push(`launch stage ${name}: name is missing or not a string`);
    if (typeof s?.run !== "function") out.push(`launch stage ${name}: run is missing or not a function`);
    if (s?.dryRun !== undefined && typeof s.dryRun !== "function") out.push(`launch stage ${name}: dryRun is not a function`);
    if (seen.has(name)) out.push(`launch stage ${name}: registered twice`);
    seen.add(name);
  }
  for (const f of files) {
    if (!stages.includes(f.stage)) out.push(`${f.rel}: its \`stage\` is not a row in STAGES`);
    else if (!f.rel.endsWith(`/${f.stage.name}.js`)) out.push(`${f.rel}: exports the stage ${f.stage.name}, not one named after the file`);
  }
  for (const [i, s] of stages.entries()) if (!files.some((f) => f.stage === s)) out.push(`launch stage ${names[i]}: comes from no file in lib/cli/launch/stages/`);
  return out;
}

/**
 * Who runs the stages. The registry (`registry`, lib/cli/launch/stages/index.js) is loaded by every one of `runners`
 * (launch and its dry run through lib/cli/launch/pipeline.js, and next) and by nothing else, so a stage added to it
 * runs in all of them; a stage file is loaded only by the registry and the other stage files, never by a runner that
 * would run its parts in a copy of its own. `edges` are `{ from, to }` imports. `extra` (`[{ rel, stage }]`, a stage a
 * runner adds of its own: next's resolve) keep the stage contract, under a name no row of `stages` has.
 */
export function stageRunnerProblems(edges, { stages, registry, runners, extra }) {
  const out = [];
  const dir = registry.slice(0, registry.lastIndexOf("/") + 1);
  const loaders = new Set(edges.filter((e) => e.to === registry).map((e) => e.from));
  for (const r of runners) if (!loaders.has(r)) out.push(`${r}: does not run STAGES (load ${registry})`);
  for (const from of [...loaders].sort()) if (!runners.includes(from)) out.push(`${from}: loads ${registry} but is not a stage runner`);
  for (const e of edges) {
    if (e.to.startsWith(dir) && e.to !== registry && !e.from.startsWith(dir)) out.push(`${e.from}: loads the stage file ${e.to}; reach a stage through STAGES`);
  }
  const names = new Set(stages.map((s) => s?.name));
  for (const { rel, stage } of extra) {
    const name = typeof stage?.name === "string" && stage.name ? stage.name : null;
    if (!name) out.push(`${rel}: its stage's name is missing or not a string`);
    else if (names.has(name)) out.push(`${rel}: its stage ${name} has the name of a row in STAGES`);
    if (typeof stage?.run !== "function") out.push(`${rel}: its stage's run is missing or not a function`);
    if (stage?.dryRun !== undefined && typeof stage.dryRun !== "function") out.push(`${rel}: its stage's dryRun is not a function`);
  }
  return out;
}
