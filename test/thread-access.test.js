import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertBotMayUseThread } from "../lib/thread-access.js";

describe("thread access guard", () => {
  it("allows logged threads", () => {
    const home = mkdtempSync(path.join(tmpdir(), "t3bot-home-"));
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      const botsDir = path.join(home, ".t3", "bots");
      mkdirSync(botsDir, { recursive: true });
      writeFileSync(
        path.join(botsDir, "Grok.threads.json"),
        JSON.stringify({ threads: [{ threadId: "th_ok" }] }),
      );
      assertBotMayUseThread("Grok", "th_ok", {});
    } finally {
      process.env.HOME = prev;
    }
  });

  it("rejects unknown threads without --any-thread", () => {
    const home = mkdtempSync(path.join(tmpdir(), "t3bot-home-"));
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      const botsDir = path.join(home, ".t3", "bots");
      mkdirSync(botsDir, { recursive: true });
      writeFileSync(path.join(botsDir, "Grok.threads.json"), JSON.stringify({ threads: [] }));
      assert.throws(() => assertBotMayUseThread("Grok", "th_x", {}), /threads\.json/);
      assertBotMayUseThread("Grok", "th_x", { "any-thread": true });
    } finally {
      process.env.HOME = prev;
    }
  });
});
