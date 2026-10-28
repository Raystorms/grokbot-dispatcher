import { mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { readJsonSafe, writeJsonAtomic } from "../json-store.js";
import { setupUiPath } from "../paths.js";

export function readSetupUiRecord(deps = {}) {
  return readJsonSafe(deps.recordFile ?? setupUiPath(), () => null);
}

/** `{ pid, port, mode, startedAt, expiresAt }`: never the link or its token. */
export function writeSetupUiRecord(record, deps = {}) {
  const file = deps.recordFile ?? setupUiPath();
  mkdirSync(path.dirname(file), { recursive: true });
  const { pid, port, mode, startedAt, expiresAt } = record;
  writeJsonAtomic(file, { pid, port, mode, startedAt, expiresAt });
}

/** Remove the record if it is still `pid`'s (a newer server may have written its own meanwhile). */
export function removeSetupUiRecord(pid, deps = {}) {
  const file = deps.recordFile ?? setupUiPath();
  try {
    if (pid === undefined || readSetupUiRecord(deps)?.pid === pid) unlinkSync(file);
  } catch {
    /* already gone */
  }
}
