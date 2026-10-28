import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { assertBotMayUseThread } from "../lib/backend/t3/thread-access.js";

/**
 * Run fn with a temporary home. os.homedir() reads HOME on Unix but USERPROFILE on Windows,
 * so both are set; otherwise the test reads the real ~/.grokbot-dispatcher on Windows.
 */
function withTempHome(fn) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-home-"));
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    assert.equal(homedir(), home);
    const botsDir = path.join(home, ".grokbot-dispatcher");
    mkdirSync(botsDir, { recursive: true });
    fn(botsDir);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("thread access guard", () => {
  it("allows logged threads", () => {
    withTempHome((botsDir) => {
      writeFileSync(
        path.join(botsDir, "Grok.threads.json"),
        JSON.stringify({ threads: [{ threadId: "th_ok" }] }),
      );
      assertBotMayUseThread("Grok", "th_ok", {});
    });
  });

  it("rejects unknown threads without --any-thread", () => {
    withTempHome((botsDir) => {
      writeFileSync(path.join(botsDir, "Grok.threads.json"), JSON.stringify({ threads: [] }));
      assert.throws(() => assertBotMayUseThread("Grok", "th_x", {}), /threads\.json/);
      assertBotMayUseThread("Grok", "th_x", { "any-thread": true });
    });
  });
});
