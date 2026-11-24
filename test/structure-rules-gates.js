/**
 * The delivery-gate registry check test/structure.test.js runs (lib/watcher/core/gates/), as a pure function like the
 * others in test/structure-rules.js, kept apart so that file does not grow; test/structure-rules.test.js feeds it inputs
 * built to break it.
 */

/**
 * The delivery gates (`gates`, the registry's rows) against the pinned order and their files. The registry asks the gates
 * named in `order`, in that order. Each gate has a non-empty string `name` no other has, a `check` function and, if it
 * has one, a boolean `atSend`. `files` (`[{ rel, gate }]`, every gate file and what it exports as `gate`) each export a
 * gate that is a row and is named after the file (`<name>.js`), and every row comes from one of them.
 */
export function gateRegistryProblems(gates, { order, files }) {
  const out = [];
  const names = gates.map((g) => (typeof g?.name === "string" && g.name ? g.name : JSON.stringify(g?.name)));
  if (names.join(",") !== order.join(",")) out.push(`GATES asks [${names.join(", ")}], the pinned order is [${order.join(", ")}]`);
  const seen = new Set();
  for (const [i, g] of gates.entries()) {
    const name = names[i];
    if (typeof g?.name !== "string" || !g.name) out.push(`delivery gate ${name}: name is missing or not a string`);
    if (typeof g?.check !== "function") out.push(`delivery gate ${name}: check is missing or not a function`);
    if (g?.atSend !== undefined && typeof g.atSend !== "boolean") out.push(`delivery gate ${name}: atSend is not a boolean`);
    if (seen.has(name)) out.push(`delivery gate ${name}: registered twice`);
    seen.add(name);
  }
  for (const f of files) {
    if (!gates.includes(f.gate)) out.push(`${f.rel}: its \`gate\` is not a row in GATES`);
    else if (!f.rel.endsWith(`/${f.gate.name}.js`)) out.push(`${f.rel}: exports the gate ${f.gate.name}, not one named after the file`);
  }
  for (const [i, g] of gates.entries()) if (!files.some((f) => f.gate === g)) out.push(`delivery gate ${names[i]}: comes from no file in lib/watcher/core/gates/`);
  return out;
}
