/**
 * The two scanners behind lib/harness/shell.js: POSIX shells and PowerShell. Each walks the text once and gives its
 * commands as `{ words, writes, depth, heredoc? }` and the scripts inside them (`$(…)`, backticks) as `{ nested, depth }`,
 * in the order they stand. Pure: no I/O.
 */

/** Collects words, redirects and nested scripts into commands: what both scanners share. */
function collector() {
  const parts = [];
  let words = [];
  let writes = [];
  let word = null;
  let heredoc;
  /** What the next word is: null for a word of the command, "write" for a file written to, "other" for one only read. */
  let target = null;
  let depth = 0;
  const endWord = () => {
    if (word === null) return;
    if (target === "write") writes.push(word);
    else if (target === null) words.push(word);
    target = null;
    word = null;
  };
  const end = () => {
    endWord();
    if (words.length || writes.length) parts.push({ words, writes, depth, ...(heredoc !== undefined ? { heredoc } : {}) });
    words = [];
    writes = [];
    heredoc = undefined;
    target = null;
  };
  return {
    parts,
    add: (text) => {
      word = (word ?? "") + text;
    },
    endWord,
    end,
    nested: (script) => parts.push({ nested: script, depth }),
    redirect: (kind) => {
      // `2>`: the digit is the stream, not a word.
      if (word !== null && /^[\d*]$/.test(word)) word = null;
      endWord();
      target = kind;
    },
    /** The body of a heredoc; it belongs to the command before it, which has ended by then. */
    heredoc: (body) => {
      const last = parts.findLast((p) => p.words);
      if (last) last.heredoc = (last.heredoc ?? "") + body;
    },
    betweenWords: () => word === null,
    open: () => {
      end();
      depth++;
    },
    close: () => {
      end();
      depth = Math.max(0, depth - 1);
    },
  };
}

/** The index just past the `)` that closes the one before `i`, quoted text skipped. */
function closing(text, i, escape) {
  let level = 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === escape) i++;
    else if (c === "'" || c === '"') {
      for (i++; i < text.length && text[i] !== c; i++) if (c === '"' && text[i] === escape) i++;
    } else if (c === "(") level++;
    else if (c === ")" && --level === 0) return i + 1;
  }
  return text.length + 1;
}

/** A `$(…)` at `i`: its script is nested (not that of `$((…))`, arithmetic), and the word gets a placeholder. Returns where it ends. */
function substitution(out, text, i, escape) {
  const end = closing(text, i + 2, escape);
  if (text[i + 2] !== "(") out.nested(text.slice(i + 2, end - 1));
  out.add("$(…)");
  return end;
}

function backticks(out, text, i) {
  let j = i + 1;
  while (j < text.length && text[j] !== "`") j += text[j] === "\\" ? 2 : 1;
  out.nested(text.slice(i + 1, j));
  out.add("$(…)");
  return j + 1;
}

/** A single-quoted string at `i`, everything in it literal. */
function singleQuoted(out, text, i) {
  const end = text.indexOf("'", i + 1);
  out.add(text.slice(i + 1, end === -1 ? text.length : end));
  return end === -1 ? text.length : end + 1;
}

function posixDoubleQuoted(out, text, i) {
  out.add("");
  for (i++; i < text.length && text[i] !== '"'; ) {
    if (text[i] === "\\" && /["\\$`\n]/.test(text[i + 1] ?? "")) {
      if (text[i + 1] !== "\n") out.add(text[i + 1]);
      i += 2;
    } else if (text[i] === "$" && text[i + 1] === "(") i = substitution(out, text, i, "\\");
    else if (text[i] === "`") i = backticks(out, text, i);
    else out.add(text[i++]);
  }
  return i + 1;
}

/** The bodies of the heredocs opened on the line that ends at `i` (its newline). Returns the start of the line after them. */
function heredocBodies(out, text, i, docs) {
  i++;
  for (const doc of docs) {
    const body = [];
    while (i < text.length) {
      const stop = text.indexOf("\n", i);
      const line = text.slice(i, stop === -1 ? text.length : stop).replace(/\r$/, "");
      i = stop === -1 ? text.length : stop + 1;
      if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.end) break;
      body.push(line);
    }
    out.heredoc(body.join("\n"));
  }
  return i;
}

/** A redirect or heredoc operator at `i`. Returns where it ends; a heredoc is added to `docs`. */
function posixRedirect(out, text, i, docs) {
  const head = text.slice(i, i + 200);
  const doc = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;|&<>()]+))/.exec(head);
  if (doc && head[2] !== "<") {
    out.endWord();
    docs.push({ tabs: doc[1] === "-", end: doc[2] ?? doc[3] ?? doc[4] });
    return i + doc[0].length;
  }
  if (head[1] === "(") {
    const end = closing(text, i + 2, "\\");
    out.nested(text.slice(i + 2, end - 1));
    out.add("$(…)");
    return end;
  }
  const op = /^(?:<<<|<<|<>|<&|<|>>|>&|>\||>)/.exec(head)[0];
  // `2>&1` writes no file.
  out.redirect(op.startsWith(">") && op !== ">&" ? "write" : "other");
  return i + op.length;
}

/** Ends a command at a separator (`;`, `|`, `&`, `&&`, `&>` is a redirect). Returns where the separator ends. */
function posixSeparator(out, text, i) {
  if (text[i] === "&" && text[i + 1] === ">") {
    out.redirect("write");
    return i + (text[i + 2] === ">" ? 3 : 2);
  }
  out.end();
  return i + 1;
}

export function scanPosix(text) {
  const out = collector();
  let docs = [];
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === "\\") {
      if (text[i + 1] !== "\n") out.add(text[i + 1] ?? "");
      i += 2;
    } else if (c === "'") i = singleQuoted(out, text, i);
    else if (c === '"') i = posixDoubleQuoted(out, text, i);
    else if (c === "$" && text[i + 1] === "(") i = substitution(out, text, i, "\\");
    else if (c === "`") i = backticks(out, text, i);
    else if (c === "#" && out.betweenWords()) i = lineEnd(text, i);
    else if (c === "\n") {
      out.end();
      i = heredocBodies(out, text, i, docs);
      docs = [];
    } else if (c === ";" || c === "|" || c === "&") i = posixSeparator(out, text, i);
    else if (c === "(" || c === ")") {
      if (c === "(") out.open();
      else out.close();
      i++;
    } else if (c === "<" || c === ">") i = posixRedirect(out, text, i, docs);
    else i = plain(out, text, i);
  }
  out.end();
  return out.parts;
}

const lineEnd = (text, i) => {
  const end = text.indexOf("\n", i);
  return end === -1 ? text.length : end;
};

/** Whitespace ends a word; anything else is part of one. */
function plain(out, text, i) {
  if (/\s/.test(text[i])) out.endWord();
  else out.add(text[i]);
  return i + 1;
}

/** PowerShell's double-quoted string: the backtick escapes, `$(…)` runs. */
function powerShellQuoted(out, text, i) {
  out.add("");
  for (i++; i < text.length && text[i] !== '"'; ) {
    if (text[i] === "`") {
      out.add(text[i + 1] ?? "");
      i += 2;
    } else if (text[i] === "$" && text[i + 1] === "(") i = substitution(out, text, i, "`");
    else out.add(text[i++]);
  }
  return i + 1;
}

/** PowerShell's single-quoted string: literal, `''` is one quote. */
function powerShellLiteral(out, text, i) {
  out.add("");
  for (i++; i < text.length; i++) {
    if (text[i] !== "'") out.add(text[i]);
    else if (text[i + 1] === "'") out.add(text[i++]);
    else break;
  }
  return i + 1;
}

/** A here-string (`@'` … `'@`) at `i`, or null when there is none. Returns where it ends. */
function hereString(out, text, i) {
  const open = /^@(['"])[ \t]*\r?\n/.exec(text.slice(i, i + 40));
  if (!open) return null;
  const from = i + open[0].length;
  const end = text.indexOf(`\n${open[1]}@`, from - 1);
  out.add(text.slice(from, end === -1 ? text.length : end));
  return end === -1 ? text.length : end + 3;
}

/** `>` or `>>` to a file, or a stream merged into another (`2>&1`). Returns where it ends. */
function powerShellRedirect(out, text, i) {
  const op = /^>>?(&\d)?/.exec(text.slice(i, i + 4));
  out.redirect(op[1] ? null : "write");
  return i + op[0].length;
}

export function scanPowerShell(text) {
  const out = collector();
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    const here = c === "@" ? hereString(out, text, i) : null;
    if (here !== null) i = here;
    else if (c === "`") {
      // A backtick at the end of a line continues it.
      const line = /^`\r?\n/.exec(text.slice(i, i + 3));
      if (!line) out.add(text[i + 1] ?? "");
      i += line ? line[0].length : 2;
    } else if (c === "'") i = powerShellLiteral(out, text, i);
    else if (c === '"') i = powerShellQuoted(out, text, i);
    else if (c === "$" && text[i + 1] === "(") i = substitution(out, text, i, "`");
    else if (c === "<" && text[i + 1] === "#") {
      const end = text.indexOf("#>", i);
      i = end === -1 ? text.length : end + 2;
    } else if (c === "#" && out.betweenWords()) i = lineEnd(text, i);
    else if (c === ";" || c === "|" || c === "\n" || c === "&") {
      // `&` is the call operator: what follows is a command of its own.
      out.end();
      i++;
    } else if (c === "(" || c === "{") {
      out.open();
      i++;
    } else if (c === ")" || c === "}") {
      out.close();
      i++;
    } else if (c === ">") i = powerShellRedirect(out, text, i);
    else i = plain(out, text, i);
  }
  out.end();
  return out.parts;
}
