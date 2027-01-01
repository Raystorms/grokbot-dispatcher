/** The output of each run of a check, in a file of its own: two runs of one check in one checkout can overlap. */
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { listDir } from "../fs-paths.js";
import { verifyLogsDir } from "../paths.js";

/** A log is there for whoever reads why a check failed, not for good: a build's can be large. */
const KEPT_MS = 2 * 86_400_000;
const READ_MAX = 256 * 1024;

function removeOld(dir, now) {
  for (const name of listDir(dir)) {
    const file = path.join(dir, name);
    try {
      if (name.endsWith(".log") && now - statSync(file).mtimeMs > KEPT_MS) rmSync(file, { force: true });
    } catch {
      /* another run removed it, or has it open */
    }
  }
}

/** A new log file named after `name`, open for writing: `{ file, fd }`. Old ones go. */
export function openLog(name, deps = {}) {
  const dir = deps.logsDir ?? verifyLogsDir();
  mkdirSync(dir, { recursive: true });
  removeOld(dir, (deps.now ?? Date.now)());
  const file = path.join(dir, `${name}-${randomBytes(4).toString("hex")}.log`);
  return { file, fd: openSync(file, "wx", 0o600) };
}

/** The last READ_MAX bytes of a log. */
export function endOfLog(file) {
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    const bytes = Buffer.alloc(Math.min(size, READ_MAX));
    return bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, size - bytes.length));
  } finally {
    closeSync(fd);
  }
}
