/**
 * A path pattern as a whole-string RegExp, for the paths a repository's files list: `*` and `?` within one path part,
 * `**` across parts (`src/**` is everything in src, `**\/x` an x anywhere), `{a,b}` either. Paths use `/`. Leaf.
 */
export function globRegExp(pattern) {
  let out = "";
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (pattern.startsWith("**/", i) && (i === 0 || pattern[i - 1] === "/")) {
      out += "(?:[^/]+/)*";
      i += 2;
    } else if (pattern.startsWith("**", i)) {
      out += ".*";
      i += 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "{" && pattern.includes("}", i)) {
      out += "(?:";
      depth++;
    } else if (c === "}" && depth) {
      out += ")";
      depth--;
    } else if (c === "," && depth) out += "|";
    else out += c.replace(/[\\^$.*+?()[\]{}|]/, "\\$&");
  }
  return new RegExp(`^${out}$`);
}
