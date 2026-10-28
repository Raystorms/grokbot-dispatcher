import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureWatcherRunning } from "../lib/watcher/supervisor.js";
import { ENV_PREFIX, envName } from "../lib/cli/env.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["node_modules", ".git"]);

function walk(dir, keep, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, keep, out);
    else if (keep(name)) out.push(full);
  }
  return out;
}

const read = (file) => readFileSync(file, "utf8");

describe("docs", () => {
  it("names every GROKBOT_DISPATCHER_ environment variable the code uses in docs/reference.md", () => {
    const reference = read(path.join(ROOT, "docs", "reference.md"));
    const sources = [...walk(path.join(ROOT, "lib"), (n) => n.endsWith(".js")), ...walk(path.join(ROOT, "bin"), (n) => n.endsWith(".mjs"))];
    const used = new Set();
    for (const file of sources) {
      const text = read(file);
      for (const m of text.matchAll(/env(?:Name|Value)\("([A-Z_]+)"/g)) used.add(envName(m[1]));
      for (const m of text.matchAll(new RegExp(`${ENV_PREFIX}[A-Z_]+`, "g"))) used.add(m[0]);
    }
    assert.ok(used.size > 0);
    const missing = [...used].filter((name) => !reference.includes(name));
    assert.deepEqual(missing, []);
  });

  it("has no UTF-8 text mangled by a CP-1252 round trip in any markdown file", () => {
    const mangled = /â€|Â[ -¿]|Ã[\u0080-¿]/;
    const bad = walk(ROOT, (n) => n.endsWith(".md"))
      .filter((file) => mangled.test(read(file)))
      .map((file) => path.relative(ROOT, file));
    assert.deepEqual(bad, []);
  });

  it("does not point code comments at docs/reference.md by heading name", () => {
    const bad = walk(path.join(ROOT, "lib"), (n) => n.endsWith(".js"))
      .filter((file) => /docs\/reference\.md,?\s*"/.test(read(file)))
      .map((file) => path.relative(ROOT, file));
    assert.deepEqual(bad, []);
  });

  it("GROKBOT_DISPATCHER_NO_WATCH=1 stops a thread command from starting the watcher, and `watch` still can", () => {
    // Isolated watch dir: never read a real watcher's pid file.
    const names = [envName("NO_WATCH"), envName("WATCH_DIR")];
    const prev = names.map((n) => process.env[n]);
    process.env[envName("NO_WATCH")] = "1";
    process.env[envName("WATCH_DIR")] = mkdtempSync(path.join(tmpdir(), "gd-nowatch-"));
    try {
      let spawned = 0;
      const deps = {
        tryTakeSpawnLock: () => true,
        spawn: () => {
          spawned += 1;
          return { pid: 1, unref() {} };
        },
      };
      assert.deepEqual(ensureWatcherRunning(deps), { started: false, reason: "disabled" });
      assert.equal(spawned, 0);
      assert.equal(ensureWatcherRunning({ ...deps, force: true, dryRun: true }).started, true);
      assert.equal(spawned, 1);
    } finally {
      names.forEach((n, i) => {
        if (prev[i] === undefined) delete process.env[n];
        else process.env[n] = prev[i];
      });
    }
  });
});
