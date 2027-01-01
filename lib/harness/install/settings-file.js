import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { harnessDir } from "../../paths.js";
import { realpathOr } from "../../fs-paths.js";
import { readText, writeAtomic } from "../../json-store.js";
import { codedError } from "../../coded-error.js";

/**
 * Reading and changing a settings file that is the user's (Claude Code's settings.json, Codex's hooks.json): its other
 * content, its indent, its mode and a link to where it really is all stay, a copy of it is kept first, and one that can't
 * be read as JSON is never written.
 */

const unreadable = (file, why) => codedError(`${file} was left as it is: ${why}`, "harness-settings-unreadable", { hint: "Fix the file (or open it in the CLI it belongs to), then run this again." });

/** The file's text, or null only when there is no such file: one that can't be read is not an empty one. */
function textOf(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw unreadable(file, `it can't be read (${e.code ?? e.message})`);
  }
  if (lstatSync(file, { throwIfNoEntry: false })) throw unreadable(file, "it is a link to a file that isn't there");
  return null;
}

/** `{ settings, text }`; a file that isn't there, or is empty, holds `{}`. */
export function readSettingsFile(file) {
  const text = textOf(file);
  if (text === null || !text.trim()) return { settings: {}, text };
  try {
    return { settings: JSON.parse(text.replace(/^\uFEFF/, "")), text };
  } catch (e) {
    throw unreadable(file, `it is not valid JSON (${e.message})`);
  }
}

/** The copies kept of a file before it is changed: the first ever, and the one before the last change. */
function keepCopy(file, text) {
  const dir = path.join(harnessDir(), "backups");
  mkdirSync(dir, { recursive: true });
  const name = file.replace(/^[A-Za-z]:/, "").replace(/[\\/]+/g, "-").replace(/^-+/, "");
  const first = path.join(dir, `${name}.first`);
  const copy = readText(first) === null ? first : path.join(dir, `${name}.last`);
  // Settings can hold a key in their `env`.
  writeFileSync(copy, text, { mode: 0o600 });
  return copy;
}

/**
 * Applies `change(settings)` (it returns the new settings, or null for no change) to the file. Returns the copy kept of
 * it, or null when nothing was written or there was nothing to copy.
 */
export function changeSettingsFile(file, change) {
  const { settings, text } = readSettingsFile(file);
  let next;
  try {
    next = change(settings);
  } catch (e) {
    throw unreadable(file, e.message);
  }
  if (!next) return null;
  const target = realpathOr(file);
  const indent = /^\uFEFF?\s*\{\s*?\n([ \t]+)/.exec(text ?? "")?.[1] ?? 2;
  const body = `${text?.startsWith("\uFEFF") ? "\uFEFF" : ""}${JSON.stringify(next, null, indent)}${!text || text.endsWith("\n") ? "\n" : ""}`;
  const copy = text ? keepCopy(file, text) : null;
  const mode = text === null ? null : statSync(target).mode & 0o777;
  // The CLI saves the same file: what it wrote since is not to be lost.
  if (textOf(file) !== text) throw unreadable(file, "it changed while it was being read");
  writeAtomic(target, body, { beforeRename: (tmp) => mode !== null && chmodSync(tmp, mode) });
  return copy;
}
