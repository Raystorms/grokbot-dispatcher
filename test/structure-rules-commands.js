/**
 * The CLI command registry check test/structure.test.js runs (lib/cli/commands/index.js#COMMAND_MODULES), as a pure
 * function like the others in test/structure-rules.js, kept apart so that file does not grow;
 * test/structure-rules.test.js feeds it inputs built to break it.
 */

/** The command names docs/reference.md gives a heading to: the first word of each code span in a heading line. */
export function referenceCommands(md) {
  const names = new Set();
  for (const line of md.split("\n")) {
    if (!/^#{2,6} /.test(line)) continue;
    for (const m of line.matchAll(/`([a-z][a-z-]*)[ `]/g)) names.add(m[1]);
  }
  return names;
}

/**
 * The command registry's rows against the command contract, the assembled help, the reference and the command files.
 * `rows` is `[{ name, module }]`, each name with the module its loader resolved to (null when it failed to load). Every
 * module has a `run` function and a non-empty string `help`; `helpText` (the whole --help) holds each module's help
 * once, two spaces in under "Commands:"; `reference` (docs/reference.md) has a heading for every name; and `files`
 * (`[{ rel, module }]`, every file in lib/cli/commands/ but the registry) are each some row's module.
 */
export function commandRegistryProblems(rows, { files, helpText, reference }) {
  const out = [];
  const documented = referenceCommands(reference);
  const checked = new Set();
  for (const { name, module } of rows) {
    if (!module) {
      out.push(`command ${name}: its module did not load`);
      continue;
    }
    if (!documented.has(name)) out.push(`command ${name}: no heading for it in docs/reference.md`);
    if (checked.has(module)) continue;
    checked.add(module);
    if (typeof module.run !== "function") out.push(`command ${name}: its module has no run function`);
    if (typeof module.help !== "string" || !module.help.trim()) {
      out.push(`command ${name}: its module has no help`);
      continue;
    }
    const entry = `\n${module.help.replace(/^/gm, "  ")}\n`;
    const count = helpText.split(entry).length - 1;
    if (count !== 1) out.push(`command ${name}: its help is in --help ${count} times, not once`);
  }
  const modules = new Set(rows.map((r) => r.module));
  for (const f of files) if (!modules.has(f.module)) out.push(`${f.rel}: is not a row's module in COMMAND_MODULES`);
  return out;
}
