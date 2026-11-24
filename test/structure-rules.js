/**
 * The checks test/structure.test.js runs, as pure functions over file lists and import edges, so the same check runs
 * on the real tree and on small inputs built to break it (test/structure-rules.test.js). Each returns a list of
 * problems (strings); empty means it passes. A new check (a registry, a banned literal) is one more function here,
 * one more `it` on the real tree and one on an input that breaks it.
 */
import { builtinModules } from "node:module";
import { specifiersIn } from "./import-scan.js";

/** Lines in a file's text: each line ended by a newline, plus a last one without. */
export const lineCount = (src) => (src === "" ? 0 : src.split("\n").length - (src.endsWith("\n") ? 1 : 0));

/** The layer `rel` is in: the first row of `layers` whose `match` takes it, or null. */
export const layerOf = (rel, layers) => layers.find((l) => l.match(rel)) ?? null;

/**
 * Import edges that break the layer table: `{ from, to }` pairs (repo-relative paths) where `to`'s layer sits above
 * `from`'s and isn't one `from`'s layer may also use (`layer.mayUse`), or `to` is in no layer; plus the backend rules:
 * a backend folder (`lib/backend/<x>/`) never loads another backend's folder, and code outside lib/backend/ loads only
 * the files `backendOpen` lists from it. `closed` maps a folder to the only folder that may load it, the layers above it
 * included (`{ "lib/watcher/core/": "lib/watcher/" }`: nothing outside the watcher loads its core). `allowed` is the exceptions, `"from -> to"`; one that no
 * longer happens is a problem too, so the list only shrinks. An edge from a file in no layer is left to unplacedFiles.
 */
export function layerProblems(edges, { layers, backendOpen, closed = {}, allowed }) {
  const out = [];
  const seen = new Set();
  const backendFolder = (rel) => /^lib\/backend\/([^/]+)\//.exec(rel)?.[1] ?? null;
  for (const { from, to } of edges) {
    const key = `${from} -> ${to}`;
    const a = layerOf(from, layers);
    if (!a) continue;
    const b = layerOf(to, layers);
    const why = [];
    if (!b) why.push(`${to} is in no layer`);
    else if (b.rank > a.rank && !(a.mayUse ?? []).includes(b.name)) why.push(`${a.name} may not import ${b.name}`);
    const fa = backendFolder(from);
    const fb = backendFolder(to);
    if (fa && fb && fa !== fb) why.push(`backend ${fa} may not load backend ${fb}'s folder`);
    if (!from.startsWith("lib/backend/") && to.startsWith("lib/backend/") && !backendOpen.includes(to)) {
      why.push(`outside lib/backend/, only ${backendOpen.join(", ")} may be loaded from it`);
    }
    // A closed folder binds the layers above it too (one below is already flagged by its rank).
    for (const [dir, openTo] of Object.entries(closed)) {
      if (!why.length && to.startsWith(dir) && !from.startsWith(openTo)) why.push(`only ${openTo} may load ${dir}`);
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

/** Characters after which a `/` starts a regex rather than dividing. */
const BEFORE_REGEX = new Set("(,=:[!&|?{};+-*%<>~^".split(""));

/**
 * `src` read as code: `code` is `src` with every string, template text, regex literal and comment blanked to spaces
 * (newlines kept, so offsets and lines still line up; code inside a template's `${…}` is kept), and `inText[i]` says
 * whether line i starts inside one of them. A line that starts in text says nothing about the code's indentation.
 * `literals` is each string and each piece of template text, `{ start, end }` in `src` (quotes, `${` and `}` included).
 */
export function scanText(src) {
  const inText = [false];
  const code = [];
  const literals = [];
  /** Where the string or template text the scan is in started. */
  let litStart = -1;
  /** Brace depth inside each `${…}` the scan is in, innermost last. */
  const exprs = [];
  let mode = "code"; // code | line | block | sq | dq | tpl | re
  let inClass = false;
  /** Index of the last non-space code character: whether a `/` after it starts a regex. */
  let prev = -1;
  /** For each open paren, whether it opens an `if`/`while`/`for`/`with` head (a `/` after its `)` starts a regex). */
  const parens = [];
  /** Index of the last `)` that closed such a head. */
  let headClose = -1;
  const blank = (c) => (c === "\n" ? "\n" : " ");
  const newline = () => {
    // A line comment, a string or a regex ends at the line's end (an unclosed one is a parse slip; recover here).
    if (mode === "line" || mode === "sq" || mode === "dq" || mode === "re") mode = "code";
    inText.push(mode !== "code");
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "\n") {
      code.push("\n");
      if ((mode === "sq" || mode === "dq") && src[i - 1] === "\\") {
        inText.push(true); // a line continued inside a string
        continue;
      }
      newline();
      continue;
    }
    if (mode === "line") {
      code.push(" ");
      continue;
    }
    if (mode === "block") {
      code.push(" ");
      if (c === "*" && n === "/") {
        code.push(" ");
        mode = "code";
        i++;
      }
      continue;
    }
    if (mode === "sq" || mode === "dq" || mode === "re" || mode === "tpl") {
      if (c === "\\") {
        code.push(" ");
        if (n === "\n" && mode === "tpl") {
          // An escaped newline in a template is still a line of the file.
          code.push("\n");
          inText.push(true);
          i++;
        } else if (n !== undefined && n !== "\n") {
          code.push(" ");
          i++;
        }
        continue;
      }
      if (mode === "tpl" && c === "$" && n === "{") {
        literals.push({ start: litStart, end: i + 2 });
        code.push(" ", " ");
        exprs.push(0);
        mode = "code";
        i++;
        continue;
      }
      code.push(" ");
      if (mode === "re") {
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) mode = "code";
      } else if (c === (mode === "sq" ? "'" : mode === "dq" ? '"' : "`")) {
        mode = "code";
        literals.push({ start: litStart, end: i + 1 });
      }
      if (mode === "code") prev = i;
      continue;
    }
    // code
    if (c === "/" && n === "/") {
      mode = "line";
      code.push(" ");
      continue;
    }
    if (c === "/" && n === "*") {
      mode = "block";
      code.push(" ", " ");
      i++;
      continue;
    }
    if (c === "/") {
      const p = prev < 0 ? "" : src[prev];
      const doubled = (p === "+" || p === "-") && src[prev - 1] === p; // `a++ / 2` divides
      const keyword = /\b(?:return|typeof|case|in|of|delete|void|throw)$/.test(src.slice(Math.max(0, i - 10), i).trimEnd());
      if (p === "" || keyword || (BEFORE_REGEX.has(p) && !doubled) || (p === ")" && prev === headClose)) {
        mode = "re";
        inClass = false;
        code.push(" ");
        continue;
      }
    }
    if (c === "'" || c === '"' || c === "`") {
      mode = c === "'" ? "sq" : c === '"' ? "dq" : "tpl";
      litStart = i;
      code.push(" ");
      continue;
    }
    if (c === "(") parens.push(/\b(?:if|while|for|with)\s*$/.test(src.slice(Math.max(0, i - 8), i)));
    if (c === ")" && parens.pop()) headClose = i;
    if (exprs.length && c === "{") exprs[exprs.length - 1]++;
    if (exprs.length && c === "}") {
      if (exprs[exprs.length - 1] === 0) {
        exprs.pop();
        mode = "tpl";
        litStart = i;
        code.push(" ");
        continue;
      }
      exprs[exprs.length - 1]--;
    }
    code.push(c);
    if (!/\s/.test(c)) prev = i;
  }
  return { code: code.join(""), inText, literals };
}

/** For each line of `src`, whether it starts inside a template, a string, a regex or a block comment (scanText). */
export const linesInText = (src) => scanText(src).inText;

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "with", "function", "return", "else", "do", "try", "typeof", "await", "new"]);
const ID = "[A-Za-z_$][\\w$]*";
/**
 * The start of a named function: a declaration, a const/let bound to one, a method (getters too), a property, or one
 * assigned to a name or a member (`flush = () => {`, `ws.onmessage = (e) => {`, a class field).
 */
const FUNCTION_HEAD = new RegExp(
  [
    `^(\\s*)(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s*\\*?\\s*(${ID})\\s*\\(`,
    `^(\\s*)(?:export\\s+)?(?:const|let|var)\\s+(${ID})\\s*=\\s*(?:async\\s+)?(?:function\\b|\\(|${ID}\\s*=>)`,
    `^(\\s*)(?:static\\s+)?(?:async\\s+)?(?:get\\s+|set\\s+)?\\*?(${ID})\\s*\\(`,
    `^(\\s*)(${ID})\\s*:\\s*(?:async\\s+)?(?:function\\b|\\(|${ID}\\s*=>)`,
    `^(\\s*)((?:${ID}\\.)*${ID})\\s*=\\s*(?:async\\s+)?(?:function\\b|\\(|${ID}\\s*=>)`,
  ].join("|"),
);
/** A line that ends a function's head and opens its body: `) {`, `) => {`, `x => {`, `=> ({`. */
const BODY_OPEN = /(?:\)|=>)\s*\(?\{\s*$/;

/**
 * The named functions in `src` and their length in lines, head to closing brace, read by indentation (the code is
 * formatted, so a body's closing brace sits at its head's indent; lines that start inside a template, a string or a
 * comment are skipped). `[{ name, line, lines }]`; anonymous callbacks are not counted.
 */
export function functionsIn(src) {
  const lines = src.split(/\r?\n/);
  const { code, inText: text } = scanText(src);
  const codeLines = code.split("\n");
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
    const method = at === 4;
    if (method) {
      // `name(…) {` is a method; `foo(x, () => {` or `on("click", function () {` is a call taking a callback, not
      // a function named foo. Tell them apart by what follows the paren that `name(` opens.
      const l = codeLines[i] ?? "";
      const open = l.indexOf("(", indent + name.length);
      let depth = 0;
      let close = -1;
      for (let k = open; k < l.length; k++) {
        if (l[k] === "(") depth++;
        else if (l[k] === ")" && --depth === 0) {
          close = k;
          break;
        }
      }
      if (close >= 0 ? !/^\s*\{\s*$/.test(l.slice(close + 1)) : !/\(\s*$/.test(l)) continue;
    }
    const takesCallback = (l) => l.includes("=>") || /\bfunction\b/.test(l);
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
 * `rel#name~2` for a second function of that name. A function over `maxLines` (factories aside) must have a ceiling and
 * be at exactly it, as sizeProblems does for files.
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

/** The names destructured in `{ a, b: c, d = 1 }` text: a, b, d. */
const destructured = (inner) => inner.split(",").map((n) => n.trim().split(/\s*[:=]\s*/)[0]).filter(Boolean);

/** The names `src` reads off `ctx`, in code (not comments or strings): `ctx.x` and `const { x } = ctx`. */
export function ctxNamesIn(src) {
  const { code } = scanText(src);
  const names = new Set();
  for (const m of code.matchAll(/\bctx\s*\??\.\s*(\w+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\{([^{}]*)\}\s*=\s*ctx\b(?!\s*\??\.)/g)) for (const n of destructured(m[1])) names.add(n);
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

/** Index of the bracket that closes the one at `at` in `code` (strings and comments already blanked), or code.length. */
function closing(code, at) {
  const open = code[at];
  const close = { "{": "}", "(": ")", "[": "]" }[open];
  let depth = 0;
  for (let i = at; i < code.length; i++) {
    if (code[i] === open) depth++;
    else if (code[i] === close && --depth === 0) return i;
  }
  return code.length;
}

/** Index of the bracket that opens the one closing at `at` in `code` (strings and comments already blanked), or 0. */
function opening(code, at) {
  const close = code[at];
  const open = { "}": "{", ")": "(", "]": "[" }[close];
  let depth = 0;
  for (let i = at; i >= 0; i--) {
    if (code[i] === close) depth++;
    else if (code[i] === open && --depth === 0) return i;
  }
  return 0;
}

/** Array methods that call their callback before they return. */
const CALLS_NOW = /\.\s*(?:forEach|map|filter|some|every|find|findIndex|findLast|findLastIndex|flatMap|reduce|reduceRight|sort|toSorted)\s*\(\s*$/;

/**
 * `code` (from scanText) with the body of every function defined in it blanked, unless it runs right away: arrow
 * functions (a block or an expression), `function` expressions and method shorthand are blanked; a callback passed
 * to an array method that calls it at once (`forEach`, `map`, …) and a function called where it is defined
 * (`(() => { … })()`) are kept. What is left runs when `code` runs.
 */
export function withoutFunctionBodies(code) {
  const out = code.split("");
  const wipe = (from, to) => {
    for (let k = from; k <= to && k < out.length; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const skipSpace = (k) => {
    while (k < code.length && /\s/.test(code[k])) k++;
    return k;
  };
  /** Where the arrow function whose `=>` is at `arrow` starts: its parameters (a list or one name). */
  const arrowStart = (arrow) => {
    let k = arrow - 1;
    while (k >= 0 && /\s/.test(code[k])) k--;
    if (code[k] === ")") return opening(code, k);
    while (k > 0 && /[\w$]/.test(code[k - 1])) k--;
    return k;
  };
  /** Whether the function spanning [start, end] is called right away: an array method's callback, or an IIFE. */
  const runsNow = (start, end) => {
    const before = code.slice(Math.max(0, start - 60), start).replace(/\basync\s*$/, "");
    if (CALLS_NOW.test(before)) return true;
    if (!/\(\s*$/.test(before)) return false;
    const k = skipSpace(end + 1);
    return code[k] === ")" && code[skipSpace(k + 1)] === "(";
  };
  /** The last index of the expression body of an arrow starting at `j`. */
  const expressionEnd = (j) => {
    let end = j;
    let ternaries = 0;
    while (end < code.length) {
      const c = code[end];
      if ("([{".includes(c)) {
        end = closing(code, end) + 1;
        continue;
      }
      if (c === "?" && (code[end + 1] === "?" || code[end + 1] === ".")) {
        end += 2; // `??` and `?.` are no ternary
        continue;
      }
      if (c === "?") ternaries++;
      if (c === ":") {
        if (ternaries === 0) break; // the `:` of a ternary the arrow sits in
        ternaries--;
      }
      if (",;)]}".includes(c)) break;
      // The body goes on over a line break only when the next line continues it (`.x`, `? a`, `&& b`, …).
      if (c === "\n" && !/[.?:&|+\-*/%<>=]/.test(code[skipSpace(end)] ?? "")) break;
      end++;
    }
    return end - 1;
  };
  let i = 0;
  while (i < code.length) {
    if (code.startsWith("=>", i)) {
      const j = skipSpace(i + 2);
      const end = code[j] === "{" ? closing(code, j) : expressionEnd(j);
      if (runsNow(arrowStart(i), end)) i += 2;
      else {
        wipe(i, end);
        i = end + 1;
      }
      continue;
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(code.slice(i, i + 64));
    if (word && (i === 0 || !/[\w$.]/.test(code[i - 1]))) {
      const after = skipSpace(i + word[0].length);
      const isFunction = word[0] === "function";
      // `name(…) {`: method shorthand (a call is never followed by a block), unless name is a statement keyword.
      const isMethod = !KEYWORDS.has(word[0]) && code[after] === "(" && code[skipSpace(closing(code, after) + 1)] === "{";
      if (isFunction || isMethod) {
        const paren = code.indexOf("(", i);
        const brace = paren < 0 ? -1 : skipSpace(closing(code, paren) + 1);
        if (brace >= 0 && code[brace] === "{") {
          const end = closing(code, brace);
          if (isFunction && runsNow(i, end)) {
            i = brace + 1;
            continue;
          }
          wipe(i, end);
          i = end + 1;
          continue;
        }
      }
      i += word[0].length;
      continue;
    }
    i++;
  }
  return out.join("");
}

/**
 * Parts a core factory (`createX(ctx)`, ctx its first parameter) reads off ctx while it is being created: anything in
 * its body that runs then (`const { delivery } = ctx`, `const d = ctx.delivery.deliver`, `ctx.folds.reset()`, a
 * `forEach` callback; at any depth, but not inside a function it defines for later). The parts are assigned one by
 * one as their factories return (index.js), so a part read at creation may not exist yet; rather than track that
 * order, the check allows no such read. The target of an assignment (`ctx.x = …`) is not a read.
 */
export function earlyPartReads(rel, src, parts) {
  const partSet = new Set(parts);
  const { code } = scanText(src);
  const codeLines = code.split("\n");
  const out = [];
  for (const f of functionsIn(src)) {
    if (!isFactory(f.name)) continue;
    // The head may run over lines; it ends at the line that opens the body.
    let headEnd = f.line - 1;
    while (headEnd < f.line + f.lines - 2 && !BODY_OPEN.test(codeLines[headEnd])) headEnd++;
    if (!/^[^(]*\(\s*ctx\b/.test(codeLines.slice(f.line - 1, headEnd + 1).join("\n"))) continue;
    const body = withoutFunctionBodies(codeLines.slice(headEnd + 1, f.line + f.lines - 2).join("\n"));
    const flag = (name) => {
      if (partSet.has(name)) out.push(`${rel}: ${f.name} reads ctx.${name} at creation, when it may not be assigned yet`);
    };
    for (const m of body.matchAll(/\bctx\s*\??\.\s*(\w+)(\s*=(?![=>]))?/g)) if (!m[2]) flag(m[1]);
    for (const m of body.matchAll(/\{([^{}]*)\}\s*=\s*ctx\b(?!\s*\??\.)/g)) for (const n of destructured(m[1])) flag(n);
  }
  return out;
}

/** The repo's top-level folders a doc may name a path under. */
const DOC_ROOTS = /^(?:bin|config|docs|lib|scripts|skills|test)\//;

/** Whether `src` exports `name`: `export const|let|var|function|async function|class name`, or `export { name }`. */
export const exportsName = (src, name) =>
  new RegExp(String.raw`\bexport\s+(?:async\s+)?(?:const|let|var|function\*?|class)\s+${name}\b`).test(src) ||
  [...src.matchAll(/\bexport\s*\{([^}]*)\}/g)].some((m) => m[1].split(",").some((part) => part.trim().split(/\s+as\s+/).pop() === name));

/**
 * What a doc names that the tree has to back. Every backtick span that is a repo path (under bin, config, docs, lib,
 * scripts, skills or test; a span with a placeholder such as `<name>` or `*` is a pattern, left alone) must exist,
 * and `path#Name` must name something that file exports. A span with ` (planned)` straight after its closing
 * backtick is the opposite: the path must not exist yet, and a `path#Name` must not be exported yet, so the PR that
 * adds it has to take the mark off. A bare registry name in capitals marked the same way (`GATES` (planned)) must
 * be exported nowhere. `exists(rel)` and `readSource(rel)` read the tree (`readSource` returns null for a missing or
 * non-code file); `allSources` is every code file's text.
 */
export function docNamesProblems(doc, { exists, readSource, allSources }) {
  const out = [];
  for (const m of doc.matchAll(/`([^`\n]+)`( \(planned\))?/g)) {
    const [, span, mark] = m;
    const planned = Boolean(mark);
    if (/^[A-Z][A-Z0-9_]+$/.test(span)) {
      if (planned && allSources.some((src) => exportsName(src, span))) out.push(`${span}: marked planned, but it is exported now; take the mark off`);
      continue;
    }
    const [rel, name] = span.split("#");
    if (!DOC_ROOTS.test(rel) || /[<>*\s]/.test(rel) || (name !== undefined && !/^\w+$/.test(name))) continue;
    if (!planned) {
      if (!exists(rel)) out.push(`${span}: named, but not in the tree (mark it (planned) if a later PR adds it)`);
      else if (name !== undefined) {
        const src = readSource(rel);
        if (src === null || !exportsName(src, name)) out.push(`${span}: ${rel} does not export ${name}`);
      }
    } else if (exists(rel) && (name === undefined || (readSource(rel) !== null && exportsName(readSource(rel), name)))) {
      out.push(`${span}: marked planned, but it is in the tree now; take the mark off`);
    }
  }
  return out;
}

/**
 * The layer table in a doc's "The layers" section against the code's: the names in the first column, in order (a row
 * may hold several, comma-separated), must be exactly `names`.
 */
export function docLayerProblems(doc, names) {
  const section = /^## The layers\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(doc)?.[1];
  if (section === undefined) return ["no 'The layers' section"];
  const listed = section
    .split("\n")
    .filter((line) => line.startsWith("|") && !/^\|[\s|:-]+\|?\s*$/.test(line))
    .slice(1)
    .flatMap((line) => [...(line.split("|")[1] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]));
  return listed.join(", ") === names.join(", ") ? [] : [`the layer table lists [${listed.join(", ")}], the test's layers are [${names.join(", ")}]`];
}

/**
 * The string literals and template text in `src`, as `[{ line, text }]` (1-based line; `text` with its quotes),
 * comments and regexes left out: scanText's `literals`, a template as its pieces of text around each `${…}`.
 */
export function stringLiteralsIn(src) {
  return scanText(src).literals.map(({ start, end }) => ({ line: src.slice(0, start).split("\n").length, text: src.slice(start, end) }));
}

/**
 * Literals that are a word they may not be: each string, or template text standing alone (stringLiteralsIn), in
 * `files` whose content is one of `words`, in any case and whatever space is around it. Prose that mentions a word
 * ("Claude Code") is not one. `files`: `[{ rel, src }]`, already narrowed to the files the ban covers.
 */
export function bannedLiteralProblems(files, words) {
  const banned = new Set(words.map((w) => w.toLowerCase()));
  const content = (text) => text.trim().replace(/^['"`}]/, "").replace(/(?:['"`]|\$\{)$/, "").trim().toLowerCase();
  return files.flatMap(({ rel, src }) =>
    stringLiteralsIn(src)
      .filter((s) => banned.has(content(s.text)))
      .map((s) => `${rel}:${s.line}: ${s.text.trim()} is a banned name`),
  );
}

/**
 * The wake table in docs/reference.md (the one headed `| \`status\` | \`reason\` | …`), as `[{ statuses, reason, resent }]`:
 * the statuses in a row's first column (a row may list several), its `reason`, and the text of its last column
 * ("Re-sent (`input-only`)"). Empty when there is no such table.
 */
export function wakeTableRows(doc) {
  const lines = doc.split("\n");
  const head = lines.findIndex((l) => /^\|\s*`status`\s*\|\s*`reason`\s*\|/.test(l));
  if (head < 0) return [];
  const rows = [];
  for (const line of lines.slice(head + 2)) {
    if (!line.startsWith("|")) break;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    rows.push({
      statuses: [...cells[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]),
      reason: /^`([^`]+)`$/.exec(cells[1] ?? "")?.[1] ?? null,
      resent: cells[cells.length - 1] ?? "",
    });
  }
  return rows;
}

/** A wake kind descriptor's contract (lib/wake/kinds/index.js): each field and the type it must have (a string non-empty). */
const KIND_FIELDS = {
  status: "string",
  reason: "string",
  hint: "function",
  supersedesCompleted: "boolean",
  completedStillSent: "boolean",
  capExempt: "boolean",
};

/**
 * The wake-kind registry against its contract, its files and the wake table. Each descriptor in `kinds` (the registry's
 * rows) has every field of the contract with its type, a `resend` in `resendKinds`, a status no other row has, and a row
 * in the wake table (`rows`, wakeTableRows) with its `reason` and a re-send column that says `yes` exactly when its
 * `resend` is `input` (re-sent under the default `input-only`). Each table row names only registered statuses. `files`
 * (`[{ rel, kind }]`, every descriptor file and what it exports as `kind`) each export a descriptor that is a row, and
 * every row comes from one of them.
 */
export function wakeKindProblems(kinds, { rows, resendKinds, files }) {
  const out = [];
  const seen = new Set();
  for (const k of kinds) {
    const name = typeof k?.status === "string" ? k.status : JSON.stringify(k?.status);
    for (const [field, type] of Object.entries(KIND_FIELDS)) if (typeof k?.[field] !== type || k[field] === "") out.push(`wake kind ${name}: ${field} is missing or not a ${type}`);
    if (!resendKinds.includes(k?.resend)) out.push(`wake kind ${name}: resend is ${JSON.stringify(k?.resend)}, not one of ${resendKinds.join(", ")}`);
    if (seen.has(k?.status)) out.push(`wake kind ${name}: registered twice`);
    seen.add(k?.status);
    const row = rows.find((r) => r.statuses.includes(k?.status));
    if (!row) {
      out.push(`wake kind ${name}: no row in the wake table in docs/reference.md`);
      continue;
    }
    if (row.reason !== k.reason) out.push(`wake kind ${name}: the wake table gives reason ${row.reason}, the descriptor ${k.reason}`);
    if (/^yes\b/.test(row.resent) !== (k.resend === "input")) out.push(`wake kind ${name}: the wake table says re-sent "${row.resent}", the descriptor's resend is ${k.resend}`);
  }
  for (const r of rows) for (const s of r.statuses) if (!seen.has(s)) out.push(`the wake table lists ${s}, which has no wake kind`);
  for (const f of files) if (!kinds.includes(f.kind)) out.push(`${f.rel}: its \`kind\` is not a row in the registry`);
  for (const k of kinds) if (!files.some((f) => f.kind === k)) out.push(`wake kind ${k?.status}: comes from no file in lib/wake/kinds/`);
  return out;
}
