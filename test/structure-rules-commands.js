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

/** A line that starts an entry (`name ...` or `a | b ...`), its indent taken off; the rest of an entry is indented further. */
const ENTRY_START = /^[a-z][a-z-]*(?: \| [a-z][a-z-]*)*(?:\s|$)/;

/** `lines` (indent off) split into whole entries, each its lines joined. */
function entriesOf(lines) {
  const out = [];
  for (const line of lines) {
    if (ENTRY_START.test(line) || !out.length) out.push(line);
    else out[out.length - 1] += `\n${line}`;
  }
  return out;
}

/** The entries of the --help "Commands:" section (up to its first blank line), each without its two-space indent. */
export function helpEntries(helpText) {
  const lines = helpText.split("\n");
  const start = lines.indexOf("Commands:") + 1;
  if (start === 0) return [];
  const end = lines.findIndex((line, i) => i >= start && line.trim() === "");
  return entriesOf(lines.slice(start, end === -1 ? undefined : end).map((line) => line.replace(/^ {2}/, "")));
}

/**
 * The command registry's rows against the command contract, the assembled help, the reference and the command files.
 * `rows` is `[{ name, module }]`, each name with the module its loader resolved to (null when it failed to load). Every
 * module has a `run` function and a non-empty string `help`; the "Commands:" section of `helpText` (the whole --help)
 * holds each module's help once, as a run of whole entries; `reference` (docs/reference.md) has a heading for every
 * name; and `files` (`[{ rel, module }]`, every file in lib/cli/commands/ but the registry, its module null when it
 * failed to load) each load and are some row's module.
 */
export function commandRegistryProblems(rows, { files, helpText, reference }) {
  const out = [];
  const documented = referenceCommands(reference);
  const listed = helpEntries(helpText);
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
    const own = entriesOf(module.help.split("\n"));
    let count = 0;
    for (let i = 0; i + own.length <= listed.length; i++) if (own.every((entry, j) => listed[i + j] === entry)) count++;
    if (count !== 1) out.push(`command ${name}: its help is in --help ${count} times, not once`);
  }
  const modules = new Set(rows.map((r) => r.module));
  for (const f of files) {
    if (!f.module) out.push(`${f.rel}: did not load`);
    else if (!modules.has(f.module)) out.push(`${f.rel}: is not a row's module in COMMAND_MODULES`);
  }
  return out;
}
