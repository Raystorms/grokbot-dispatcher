import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findShellThread, matchShortThreadId, resolveThreadId } from "../lib/backend/t3/thread-id.js";
import { cliEnv } from "./cli-env.js";
import { ARCHIVED_THREAD_UUID, OTHER_THREAD_ID, THREAD_ID, threadKey } from "./fixtures.js";
import { upsertThread } from "../lib/state/thread-store.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "grokbot-dispatcher.mjs");
const FULL = THREAD_ID;
const OTHER = OTHER_THREAD_ID;
const ARCHIVED = threadKey("p", ARCHIVED_THREAD_UUID);

const log = (ids) => () => ids.map((threadId) => ({ threadId }));
const shell = { threads: [{ id: FULL }, { id: OTHER }], archivedThreads: [{ id: ARCHIVED }] };

describe("short thread ids", () => {
  it("a full id the bot has is used as is, without a lookup in T3", async () => {
    const fetchShell = () => assert.fail("no lookup for a full id the store has");
    assert.equal(await resolveThreadId(FULL, { botId: "appbot", readLog: log([FULL]), readStore: () => [], fetchShell }), FULL);
  });

  it("a full id nothing knows is used as typed (T3 answers for it); an id of another shape is never looked up", async () => {
    assert.equal(await resolveThreadId(FULL, { botId: "appbot", readLog: log([]), readStore: () => [], fetchShell: async () => ({ threads: [] }) }), FULL);
    const fetchShell = () => assert.fail("no lookup");
    assert.equal(await resolveThreadId("thread:delegated:x", { botId: "appbot", readLog: log([]), readStore: () => [], fetchShell }), "thread:delegated:x");
  });

  it("the start of the thread's own id resolves from the bot's registry, any case, without asking T3", async () => {
    const fetchShell = () => assert.fail("found in the registry");
    assert.equal(await resolveThreadId("f00dcafe", { botId: "appbot", readLog: log([FULL, OTHER]), fetchShell }), FULL);
    assert.equal(await resolveThreadId("F00DCAFE-1234", { botId: "appbot", readLog: log([FULL]), fetchShell }), FULL);
  });

  it("falls back to T3's threads (archived too) when the bot's registry has no match", async () => {
    assert.equal(await resolveThreadId("f00dcafe", { botId: "corebot", readLog: log([]), fetchShell: async () => shell }), FULL);
    assert.equal(await resolveThreadId("5eed1234", { readLog: log([]), fetchShell: async () => shell }), ARCHIVED);
  });

  it("fails clearly when ambiguous, unknown or too short", async () => {
    const opts = { readLog: log([]), fetchShell: async () => shell };
    await assert.rejects(resolveThreadId("f00d", opts), /matches 2 threads/);
    await assert.rejects(resolveThreadId("deadbeef", opts), /No thread matches "deadbeef"/);
    await assert.rejects(resolveThreadId("cd0", opts), /too short/);
    assert.deepEqual(matchShortThreadId("f00dc", [FULL, FULL, null]), [FULL]);
  });
});

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
      let json = null;
      try {
        json = JSON.parse(stdout.trim().split("\n").pop() ?? "");
      } catch {
        json = null;
      }
      resolve({ code: error ? error.code : 0, json, stdout });
    });
  });
}

describe("review follow-up 7", () => {
  it("a thread found by a short id among the archived ones is found by its full id there too (notify test)", async () => {
    const shell = { threads: [{ id: FULL }], archivedThreads: [{ id: ARCHIVED, status: "completed" }] };
    const id = await resolveThreadId("5eed1234", { fetchShell: async () => shell, readLog: () => [] });
    assert.equal(id, ARCHIVED);
    assert.deepEqual(findShellThread(shell, id), { id: ARCHIVED, status: "completed" });
    assert.equal(findShellThread(shell, FULL)?.id, FULL);
    assert.equal(findShellThread(shell, OTHER), null);
    assert.equal(findShellThread({}, FULL), null);
  });
});

describe("commands taking --thread accept a short id (the CLI)", () => {
  it("compact with a short id of a thread the bot launched passes the ownership check", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-shortid-"));
    const bots = path.join(home, ".grokbot-dispatcher");
    mkdirSync(bots, { recursive: true });
    upsertThread({ bot: "appbot", threadId: FULL, projectId: "p", title: "t", createdAt: "2026-10-22T18:45:46.019Z" }, { dir: bots });
    const env = cliEnv(home);
    for (const args of [
      ["compact", "--bot", "appbot", "--thread", "f00dcafe"],
      ["interrupt", "--bot", "appbot", "--thread", "f00dcafe"],
      ["settle", "--bot", "appbot", "--thread", "f00dcafe"],
    ]) {
      const out = await runCli(args, env);
      // No T3 to talk to here, so it fails later, but not on the short id.
      assert.equal(out.json?.ok, false, out.stdout);
      assert.doesNotMatch(out.json.error, /not one of this bot's threads|--any-thread|No thread matches/, `${args[0]}: ${out.json.error}`);
    }
  });
});
