import path from "node:path";

/** `src` with its comments taken out; strings and template literals are kept as they are. */
export function withoutComments(src) {
  let out = "";
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      out += c;
      if (c === "\\") {
        out += src[++i] ?? "";
        continue;
      }
      if (c === quote || (c === "\n" && quote !== "`")) quote = null;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 1;
      out += " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    out += c;
  }
  return out;
}

const ANY_LOAD = /(?:\b(?:import|export)\b[^"'`;]*?\bfrom\s*|\bimport\s*\(?\s*)(["'`])([^"'`$]+)\1/g;
const STATIC_LOAD = /(?:\b(?:import|export)\b[^"'`;()]*?\bfrom\s*|\bimport\s*)(["'`])([^"'`$]+)\1/g;

/**
 * Every module a module loads by path: `import ... from`, `export ... from`, bare `import "x"` and
 * dynamic `import("x")` (quoted or a plain template literal), outside comments, resolved against the
 * module's folder `rel` is in (packages and node: builtins left out). `dynamic: false` leaves the
 * `import("x")` ones out: what the module loads before any of its code runs.
 */
export function loadsIn(src, rel, { dynamic = true } = {}) {
  return [...withoutComments(src).matchAll(dynamic ? ANY_LOAD : STATIC_LOAD)]
    .map((m) => m[2])
    .filter((spec) => spec.startsWith("."))
    .map((spec) => path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)));
}

/**
 * The names a module takes from the modules it loads with `import("x")`, outside comments:
 * `const { a, b: c } = await import("x")` (a, b) and `(await import("x")).a` (a). `[{ from, names }]`, as
 * importsOf gives them for static imports; one taken any other way (whole, as `const m = await import("x")`, or
 * through `.then`) has no names, which the guards that go by name refuse (test/backends.test.js).
 */
export function dynamicImportsIn(src, rel) {
  const re = /(?:\{([^{}]*)\}\s*=\s*)?(?:\(\s*)?(?:await\s+)?\bimport\s*\(\s*(["'`])([^"'`$]+)\2\s*\)(?:\s*\)\s*\.\s*(\w+))?/g;
  return [...withoutComments(src).matchAll(re)]
    .filter((m) => m[3].startsWith("."))
    .map((m) => ({
      from: path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[3])),
      names: [...(m[1] ?? "").split(",").map((n) => n.trim().split(/\s*[:=]\s*/)[0]), m[4] ?? ""].filter(Boolean),
    }));
}
