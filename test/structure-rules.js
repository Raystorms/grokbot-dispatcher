/**
 * The checks test/structure.test.js runs, as pure functions over file lists and import edges, so the same check runs
 * on the real tree and on small inputs built to break it. Each returns a list of problems (strings); empty means it
 * passes. A new check (a registry, a banned literal) is one more function here and one more `it` there.
 */
import { builtinModules } from "node:module";
import { specifiersIn, withoutComments } from "./import-scan.js";

/** Lines in a file's text, counted as `wc -l` does. */
export const lineCount = (src) => (src === "" ? 0 : src.split("\n").length - (src.endsWith("\n") ? 1 : 0));

/** The layer `rel` is in: the first row of `layers` whose `match` takes it, or null. */
export const layerOf = (rel, layers) => layers.find((l) => l.match(rel)) ?? null;

/**
 * Import edges that break the layer table: `{ from, to }` pairs (repo-relative paths) where `to`'s layer sits above
 * `from`'s and isn't one `from`'s layer may also use (`layer.mayUse`), plus the backend rules: a backend folder
 * (`lib/backend/<x>/`) never loads another backend's folder, and code outside lib/backend/ loads only the files
 * `backendOpen` lists from it. `allowed` is the exceptions, `"from -> to"`; one that no longer happens is a problem
 * too, so the list only shrinks.
 */
export function layerProblems(edges, { layers, backendOpen, allowed }) {
  const out = [];
  const seen = new Set();
  const backendFolder = (rel) => /^lib\/backend\/([^/]+)\//.exec(rel)?.[1] ?? null;
  for (const { from, to } of edges) {
    const key = `${from} -> ${to}`;
    const a = layerOf(from, layers);
    const b = layerOf(to, layers);
    if (!a || !b) continue; // layerless files are reported by unplacedFiles
    const why = [];
    if (b.rank > a.rank && !(a.mayUse ?? []).includes(b.name)) why.push(`${a.name} may not import ${b.name}`);
    const fa = backendFolder(from);
    const fb = backendFolder(to);
    if (fa && fb && fa !== fb) why.push(`backend ${fa} may not load backend ${fb}'s folder`);
    if (!from.startsWith("lib/backend/") && to.startsWith("lib/backend/") && !backendOpen.includes(to)) {
      why.push(`outside lib/backend/, only ${backendOpen.join(", ")} may be loaded from it`);
    }
    if (!why.length) continue;
    if (key in allowed) {
      seen.add(key);
      continue;
    }
    out.push(`${key}: ${why.join("; ")}`);
  }
  for (const key of Object.keys(allowed)) if (!seen.has(key)) out.push(`${key}: allowed, but no longer breaks the table; take it off the list`);
  return out;
}

/** Files no layer takes: a new folder gets a row in the table on purpose. */
export const unplacedFiles = (files, layers) => files.filter((rel) => !layerOf(rel, layers)).map((rel) => `${rel}: in no layer`);

/**
 * Tarjan's strongly connected components over `graph` (Map of node -> iterable of nodes). Returns the cycles: each
 * component of two or more modules, or one that loads itself, as a sorted list; the list of them sorted too.
 */
export function cyclesIn(graph) {
  let index = 0;
  const idx = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const out = [];
  const visit = (v) => {
    // Iterative, so a long import chain can't overflow the call stack.
    const work = [[v, [...(graph.get(v) ?? [])], 0]];
    idx.set(v, index);
    low.set(v, index++);
    stack.push(v);
    onStack.add(v);
    while (work.length) {
      const frame = work[work.length - 1];
      const [node, next] = frame;
      if (frame[2] < next.length) {
        const w = next[frame[2]++];
        if (!idx.has(w)) {
          idx.set(w, index);
          low.set(w, index++);
          stack.push(w);
          onStack.add(w);
          work.push([w, [...(graph.get(w) ?? [])], 0]);
        } else if (onStack.has(w)) low.set(node, Math.min(low.get(node), idx.get(w)));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1][0];
        low.set(parent, Math.min(low.get(parent), low.get(node)));
      }
      if (low.get(node) === idx.get(node)) {
        const comp = [];
        let w;
        do {
          w = stack.pop();
          onStack.delete(w);
          comp.push(w);
        } while (w !== node);
        if (comp.length > 1 || [...(graph.get(node) ?? [])].includes(node)) out.push(comp.sort());
      }
    }
  };
  for (const v of graph.keys()) if (!idx.has(v)) visit(v);
  return out.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

/** Cycles not on `allowed` (each a sorted list of modules), and allowed ones that are gone. */
export function cycleProblems(cycles, allowed) {
  const keyOf = (c) => [...c].sort().join(" <-> ");
  const found = new Set(cycles.map(keyOf));
  const ok = new Set(allowed.map(keyOf));
  return [
    ...[...found].filter((k) => !ok.has(k)).map((k) => `import cycle: ${k}`),
    ...[...ok].filter((k) => !found.has(k)).map((k) => `allowed cycle ${k} is gone; take it off the list`),
  ];
}

/** The note a file over the limit carries in its first lines, saying why it is that long. */
export const SIZE_NOTE = /Over 400 lines:/;

/**
 * File sizes against the ratchet. `files` is `[{ rel, src }]`. A file over `maxLines` must have a ceiling in
 * `ceilings` (so a new file can't be over it) and be at exactly that ceiling: a file that grew fails, and one that
 * shrank fails until its ceiling comes down with it, so the baseline only goes down. A file over `maxLines` also needs
 * the size note in its first `noteWithin` lines unless it is in `noNote` (today's files without one).
 */
export function sizeProblems(files, { ceilings, noNote, maxLines = 400, noteWithin = 20 }) {
  const out = [];
  const byRel = new Map(files.map((f) => [f.rel, f]));
  for (const { rel, src } of files) {
    const n = lineCount(src);
    if (n <= maxLines) continue;
    const ceiling = ceilings[rel];
    if (ceiling == null) out.push(`${rel}: ${n} lines, over ${maxLines}; split it (a new file may not be over ${maxLines} lines)`);
    else if (n > ceiling) out.push(`${rel}: grew to ${n} lines, over its ceiling of ${ceiling}`);
    else if (n < ceiling) out.push(`${rel}: down to ${n} lines; lower its ceiling from ${ceiling} to ${n}`);
    const hasNote = SIZE_NOTE.test(src.split("\n").slice(0, noteWithin).join("\n"));
    if (!hasNote && !noNote.includes(rel)) out.push(`${rel}: ${n} lines with no "Over ${maxLines} lines: …" note in its first ${noteWithin} lines`);
    if (hasNote && noNote.includes(rel)) out.push(`${rel}: has its size note now; take it off the no-note list`);
  }
  for (const rel of Object.keys(ceilings)) {
    const f = byRel.get(rel);
    if (!f) out.push(`${rel}: has a size ceiling but is gone; take it off the list`);
    else if (lineCount(f.src) <= maxLines) out.push(`${rel}: ${lineCount(f.src)} lines, no longer over ${maxLines}; take its ceiling off the list`);
  }
  for (const rel of noNote) {
    const f = byRel.get(rel);
    if (!f || lineCount(f.src) <= maxLines) out.push(`${rel}: on the no-note list but not over ${maxLines} lines; take it off`);
  }
  return out;
}

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "with", "function", "return", "else", "do", "try", "typeof", "await", "new"]);
const ID = "[A-Za-z_$][\\w$]*";
/** The start of a named function: a declaration, a const/let bound to one, a method, or an object property. */
const FUNCTION_HEAD = new RegExp(
  [
    `^(\\s*)(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s*\\*?\\s*(${ID})\\s*\\(`,
    `^(\\s*)(?:export\\s+)?(?:const|let|var)\\s+(${ID})\\s*=\\s*(?:async\\s+)?(?:function\\b|\\(|${ID}\\s*=>)`,
    `^(\\s*)(?:static\\s+)?(?:async\\s+)?\\*?(${ID})\\s*\\(`,
    `^(\\s*)(${ID})\\s*:\\s*(?:async\\s+)?(?:function\\b|\\(|${ID}\\s*=>)`,
  ].join("|"),
);
/** A line that ends a function's head and opens its body: `) {`, `) => {`, `x => {`. */
const BODY_OPEN = /(?:\)|=>)\s*\{\s*$/;

/**
 * For each line of `src`, whether it starts inside a template literal, a string or a block comment: such a line is
 * text, not code, so its indentation says nothing about where a function ends. Reads strings, comments, regex
 * literals and `${…}` inside templates (nested templates too).
 */
export function linesInText(src) {
  const out = [false];
  /** Brace depth of each `${…}` the scan is inside, innermost last. */
  const exprs = [];
  let mode = "code"; // code | line | block | sq | dq | tpl | re
  let inClass = false;
  /** The last non-space character outside text: decides whether a `/` starts a regex or divides. */
  let prev = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "\n") {
      if (mode === "line") mode = "code";
      out.push(mode !== "code" && mode !== "re");
      continue;
    }
    if (mode === "line") continue;
    if (mode === "block") {
      if (c === "*" && n === "/") {
        mode = "code";
        i++;
      }
      continue;
    }
    if (mode === "sq" || mode === "dq") {
      if (c === "\\") i++;
      else if (c === (mode === "sq" ? "'" : '"')) mode = "code";
      continue;
    }
    if (mode === "re") {
      if (c === "\\") i++;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) mode = "code";
      continue;
    }
    if (mode === "tpl") {
      if (c === "\\") i++;
      else if (c === "`") mode = "code";
      else if (c === "$" && n === "{") {
        exprs.push(0);
        mode = "code";
        i++;
      }
      continue;
    }
    // code
    if (c === "/" && n === "/") mode = "line";
    else if (c === "/" && n === "*") {
      mode = "block";
      i++;
    } else if (c === "/" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /\b(?:return|typeof|case)$/.test(src.slice(Math.max(0, i - 8), i).trimEnd()))) {
      mode = "re";
      inClass = false;
    } else if (c === "'") mode = "sq";
    else if (c === '"') mode = "dq";
    else if (c === "`") mode = "tpl";
    else if (c === "{" && exprs.length) exprs[exprs.length - 1]++;
    else if (c === "}" && exprs.length) {
      if (exprs[exprs.length - 1] === 0) {
        exprs.pop();
        mode = "tpl";
      } else exprs[exprs.length - 1]--;
    }
    if (mode === "code" && !/\s/.test(c)) prev = c;
    else if (mode !== "code") prev = "x";
  }
  return out;
}

/**
 * The named functions in `src` and their length in lines, head to closing brace, read by indentation (the code is
 * formatted, so a body's closing brace sits at its head's indent; lines inside templates, strings and comments are
 * skipped). `[{ name, line, lines }]`; anonymous callbacks are not counted.
 */
export function functionsIn(src) {
  const lines = src.split(/\r?\n/);
  const text = linesInText(src);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (text[i]) continue;
    const m = FUNCTION_HEAD.exec(lines[i]);
    if (!m) continue;
    const groups = m.slice(1);
    const at = groups.findIndex((g) => g !== undefined);
    const indent = groups[at].length;
    const name = groups[at + 1];
    if (KEYWORDS.has(name)) continue;
    // A method's head takes no function: `foo(x, () => {` or `on("click", function () {` is a call taking a
    // callback, not a function named foo.
    const method = at === 4;
    const takesCallback = (l) => l.includes("=>") || /\bfunction\b/.test(l);
    if (method && takesCallback(lines[i])) continue;
    let inBody = BODY_OPEN.test(lines[i]);
    if (!inBody && /[;,]\s*$/.test(lines[i])) continue; // a one-line function or a call, no body block
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || text[j]) continue;
      const li = l.length - l.trimStart().length;
      if (li > indent) continue;
      if (li < indent) break;
      if (!inBody) {
        // A head that runs over lines (params on their own lines) ends at this indent with `) {` or `}) => {`.
        if (BODY_OPEN.test(l) && /^\s*[)}]/.test(l) && !(method && takesCallback(l))) {
          inBody = true;
          continue;
        }
        break;
      }
      if (/^\s*\}/.test(l)) end = j;
      break;
    }
    if (end > 0) out.push({ name, line: i + 1, lines: end - i + 1 });
  }
  return out;
}

/** The `create*` factories are exempt from the function cap: they hold their part's inner functions, which are checked. */
export const isFactory = (name) => /^create[A-Z]/.test(name);

/**
 * Function sizes against the ratchet. `files` is `[{ rel, src }]`; `ceilings` is `{ "rel#name": lines }`, and
 * `rel#name~2` for a second function of that name. A function over `maxLines` (factories aside) must have a ceiling and be at exactly it, as sizeProblems does for files.
 */
export function functionProblems(files, { ceilings, maxLines = 150 }) {
  const out = [];
  const seen = new Map();
  for (const { rel, src } of files) {
    const count = new Map();
    for (const f of functionsIn(src)) {
      // Two functions of one name in a file are told apart by order: `name`, then `name~2`, …
      const nth = (count.get(f.name) ?? 0) + 1;
      count.set(f.name, nth);
      if (isFactory(f.name)) continue;
      seen.set(`${rel}#${f.name}${nth > 1 ? `~${nth}` : ""}`, f.lines);
    }
  }
  for (const [key, n] of seen) {
    if (n <= maxLines) continue;
    const ceiling = ceilings[key];
    if (ceiling == null) out.push(`${key}: ${n} lines, over ${maxLines}; split it`);
    else if (n > ceiling) out.push(`${key}: grew to ${n} lines, over its ceiling of ${ceiling}`);
    else if (n < ceiling) out.push(`${key}: down to ${n} lines; lower its ceiling from ${ceiling} to ${n}`);
  }
  for (const key of Object.keys(ceilings)) {
    const n = seen.get(key);
    if (n == null) out.push(`${key}: has a size ceiling but is gone; take it off the list`);
    else if (n <= maxLines) out.push(`${key}: ${n} lines, no longer over ${maxLines}; take its ceiling off the list`);
  }
  return out;
}

/** Node built-ins `src` loads (`node:x` or a bare built-in name), outside comments. */
export function builtinsIn(src) {
  const builtins = new Set(builtinModules);
  return specifiersIn(src).filter((s) => s.startsWith("node:") || builtins.has(s.split("/")[0]));
}

/** The parts of the watcher core: what a factory body assigns to `ctx.<name>` (two-space indent: the factory's own body). */
export function partsAssigned(src) {
  return [...src.matchAll(/^ {2}ctx\.(\w+)\s*=(?!=)/gm)].map((m) => m[1]);
}

/** The names `src` reads off `ctx`, outside comments: `ctx.x` and `const { x } = ctx`. */
export function ctxNamesIn(src) {
  const code = withoutComments(src);
  const names = new Set();
  for (const m of code.matchAll(/\bctx\??\.(\w+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\{([^{}]*)\}\s*=\s*ctx\b(?!\s*\.)/g)) {
    for (const n of m[1].split(",")) {
      const name = n.trim().split(/\s*[:=]\s*/)[0];
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * The core's ctx coupling: each file's set of parts reached through ctx must equal its row in `expected`
 * (`{ rel: [part, …] }`), so a new edge between parts shows up in a diff of the test.
 */
export function ctxEdgeProblems(files, parts, expected) {
  const out = [];
  const partSet = new Set(parts);
  const seen = new Set();
  for (const { rel, src } of files) {
    seen.add(rel);
    const got = [...ctxNamesIn(src)].filter((n) => partSet.has(n)).sort();
    const want = [...(expected[rel] ?? [])].sort();
    const added = got.filter((n) => !want.includes(n));
    const dropped = want.filter((n) => !got.includes(n));
    if (added.length) out.push(`${rel}: reaches ${added.map((n) => `ctx.${n}`).join(", ")}, not in its row; add the edge on purpose`);
    if (dropped.length) out.push(`${rel}: no longer reaches ${dropped.map((n) => `ctx.${n}`).join(", ")}; take it off its row`);
  }
  for (const rel of Object.keys(expected)) if (!seen.has(rel)) out.push(`${rel}: has a ctx row but is gone; take it off`);
  return out;
}

/**
 * Parts a factory reads off ctx while it is being created: in a statement of the factory's own body (two-space indent),
 * `const { delivery } = ctx`, `const d = ctx.delivery.deliver`, `ctx.folds.reset()`. The parts are assigned after
 * every factory has run, so what it reads is undefined. A statement that only defines a function (`=>`, `function`)
 * reads ctx later, when it is called, and the target of an assignment (`ctx.x = …`) is not a read.
 */
export function earlyPartReads(rel, src, parts) {
  const partSet = new Set(parts);
  const lines = src.split(/\r?\n/);
  const text = linesInText(src);
  const out = [];
  const flag = (name) => {
    if (partSet.has(name)) out.push(`${rel}: takes ctx.${name} at creation, before it is assigned`);
  };
  lines.forEach((line, i) => {
    if (text[i] || !/^ {2}\S/.test(line)) return;
    const code = withoutComments(line);
    const destructure = /^ {2}(?:const|let|var)\s+\{([^{}]*)\}\s*=\s*ctx\s*;?\s*$/.exec(code);
    if (destructure) {
      for (const n of destructure[1].split(",")) flag(n.trim().split(/\s*[:=]\s*/)[0]);
      return;
    }
    const read = code.replace(/^ {2}ctx\.\w+\s*=(?!=)/, "");
    if (/=>|\bfunction\b/.test(read)) return;
    for (const m of read.matchAll(/\bctx\??\.(\w+)/g)) flag(m[1]);
  });
  return out;
}
