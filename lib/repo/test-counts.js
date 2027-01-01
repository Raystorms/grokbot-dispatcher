/** Pass and fail counts read from a test run's output, for the runners that print them. Pure. */

const WORDS = { passed: "pass", failed: "fail", skipped: "skipped", ignored: "skipped" };

/** `12 passed, 1 failed, 3 skipped` in any order, added up over `lines`. */
function counted(lines) {
  const out = { pass: 0, fail: 0, skipped: 0 };
  for (const line of lines) for (const m of line.matchAll(/(\d+) (passed|failed|skipped|ignored)\b/g)) out[WORDS[m[2]]] += Number(m[1]);
  return { tests: out.pass + out.fail + out.skipped, ...out };
}

/**
 * Counts from the last summary printed, or null when there is none it knows: node's runner (`# pass 12` in TAP,
 * `ℹ pass 12` in its spec reporter), cargo (one summary per crate, added up), pytest, vitest and jest.
 */
export function testCounts(output) {
  // eslint-disable-next-line no-control-regex
  const text = String(output ?? "").replace(/\u001b\[[\d;]*m/g, "");
  const counts = {};
  for (const m of text.matchAll(/^\s*(?:#|ℹ)\s*(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+([\d.]+)\s*$/gm)) {
    counts[m[1] === "duration_ms" ? "durationMs" : m[1]] = Math.round(Number(m[2]));
  }
  if (Number.isFinite(counts.tests)) return counts;
  const cargo = text.match(/^test result: .*$/gm);
  if (cargo) return counted(cargo);
  const last = text.match(/^(?:=+ .*\b\d+ (?:passed|failed)\b.* in [\d.]+s.*|\s*Tests:?\s+.*\b\d+ (?:passed|failed)\b.*)$/gm)?.at(-1);
  return last ? counted([last]) : null;
}
