import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { harnessDir } from "../paths.js";
import { readText } from "../json-store.js";
import { redactSecrets } from "../redact.js";

/**
 * `harness/events.log`: one JSON line for each call a guard stopped or let through on an allowance, each rule that held
 * one, and each error a hook swallowed. It is how a lead sees which rules threads break, and that a hook is broken. Never
 * the command itself.
 */

const MAX_BYTES = 256 * 1024;
const file = () => path.join(harnessDir(), "events.log");

/** Adds a line; `text` fields are redacted. Never throws: a full disk must not stop the thread. */
export function logHarness(kind, fields = {}) {
  try {
    mkdirSync(harnessDir(), { recursive: true });
    const clean = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, redactSecrets(v)]));
    appendFileSync(file(), `${JSON.stringify({ at: new Date().toISOString(), kind, ...clean })}\n`);
    if (statSync(file()).size > MAX_BYTES) renameSync(file(), `${file()}.1`);
  } catch {
    /* the log is a help, not a part of the work */
  }
}

/** The last `count` lines, newest last. */
export function readHarnessLog(count) {
  const lines = `${readText(`${file()}.1`) ?? ""}${readText(file()) ?? ""}`.split("\n").filter(Boolean).slice(-count);
  return lines.flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}
