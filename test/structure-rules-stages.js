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
