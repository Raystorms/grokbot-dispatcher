import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { assertBotMayUseThread } from "../lib/state/thread-access.js";
import { upsertThread } from "../lib/state/thread-store.js";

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
      upsertThread({ bot: "Grok", threadId: "th_ok" }, { dir: botsDir });
      assertBotMayUseThread("Grok", "th_ok", {});
      // Another bot's thread is not this one's.
      upsertThread({ bot: "KitBot", threadId: "th_kit" }, { dir: botsDir });
      assert.throws(() => assertBotMayUseThread("Grok", "th_kit", {}), /not one of this bot's threads/);
    });
  });

  it("rejects unknown threads without --any-thread", () => {
    withTempHome((botsDir) => {
      assert.throws(() => assertBotMayUseThread("Grok", "th_x", {}), /not one of this bot's threads.*--any-thread/);
      assertBotMayUseThread("Grok", "th_x", { "any-thread": true });
    });
  });
});
