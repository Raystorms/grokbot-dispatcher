import { execFile } from "node:child_process";

/**
 * How long one system command of `stats` may take before it is killed, so the whole answer stays near 2 s.
 * PowerShell's cold start alone can take a second.
 */
export const PROBE_TIMEOUT_MS = 1700;

/**
 * Run a system command for `stats`: `{ ok, stdout, missing }`. Never rejects: a command that is missing (`missing`),
 * fails or times out is `ok: false`, with whatever it had printed by then. `deps.execFile` replaces `execFile` for
 * tests.
 */
export function probe(file, args, deps = {}) {
  return new Promise((resolve) => {
    const answer = (error, stdout) => resolve({ ok: !error, stdout: String(stdout ?? ""), missing: error?.code === "ENOENT" });
    try {
      (deps.execFile ?? execFile)(file, args, { timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true, encoding: "utf8" }, answer);
    } catch (error) {
      answer(error);
    }
  });
}
