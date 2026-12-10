// Child-process helpers for the tests that start a real helper process (the tray tests).
import { writeFileSync } from "node:fs";
import path from "node:path";

/** Whether `pid` is a live process (any failure to signal it counts as gone, unlike lib/process-util's isPidAlive). */
export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Kills a pid not yet seen gone; a ChildProcess is killed through Node, which skips one already reaped. */
export const killQuietly = (target) => {
  try {
    if (typeof target === "number") process.kill(target, "SIGKILL");
    else target?.kill("SIGKILL");
  } catch {
    /* already gone */
  }
};

/** Resolves when `child` has exited (at once if it already has). */
export const exited = (child) => (child.exitCode != null || child.signalCode != null ? Promise.resolve() : new Promise((r) => child.once("exit", r)));

/**
 * Resolves with the first stdout line of `child` that matches `re`; rejects after `timeoutMs`. `stderr: true` also
 * collects stderr into the rejection's message; `eol` is what stdout is split on.
 */
export function lineFrom(child, re, { timeoutMs = 20_000, stderr = false, eol = "\n" } = {}) {
  return new Promise((resolve, reject) => {
    let buf = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error(`no ${re} line; got: ${buf}${stderr ? ` stderr: ${err}` : ""}`)), timeoutMs);
    if (stderr) {
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk) => (err += chunk));
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const hit = buf.split(eol).find((l) => re.test(l));
      if (hit) {
        clearTimeout(timer);
        resolve(hit);
      }
    });
  });
}

/** Polls until `pid` is gone; returns the ms it took, or rejects after `maxMs`. */
export async function goneWithin(pid, maxMs) {
  const start = Date.now();
  while (alive(pid)) {
    if (Date.now() - start > maxMs) throw new Error(`helper ${pid} still running after ${maxMs} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return Date.now() - start;
}

/** The watcher's pid file in `dir`, as the tray helper reads it. */
export const writePidFile = (dir, pid) => writeFileSync(path.join(dir, "watch.pid.json"), `${JSON.stringify({ pid, trackedThreads: 2, lastError: null })}\n`);
