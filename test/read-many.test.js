// `read` takes several threads in one call (`--thread a --thread b`, or the ids after the command), so a wake that
// left out more than one thread's message (lib/wake/hints.js readNote) names them all in one command: one JSON output
// with each thread's read, one that fails not stopping the rest.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cliEnv } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";
import { parseArgv } from "../lib/cli/parse-args.js";

const CLI = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const TOKEN = `${"a".repeat(20)}.${"b".repeat(20)}`;

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
      let json = null;
      try {
        json = JSON.parse(stdout.trim().split("\n").pop() ?? "");
      } catch {
        json = null;
      }
      resolve({ code: error ? error.code : 0, json, stdout, stderr });
    });
  });
}

const thread = (id, title) => ({ id, title, projectId: "p", status: "idle", providerInstanceId: "codex", modelSelection: { model: "gpt" } });
const detail = (title, reply) => ({
  projection: {
    thread: { title, modelSelection: { model: "gpt" }, providerInstanceId: "codex" },
    runs: [{ id: "r1", ordinal: 1, status: "completed" }],
    runtimeRequests: [],
    turnItems: [],
    visibleTurnItems: [
      { position: 0, item: { id: "u1", messageId: "m-u1", type: "user_message", text: "go", status: "completed", startedAt: "2026-10-01T00:00:00Z" } },
      { position: 1, item: { id: "a1", type: "assistant_message", text: reply, status: "completed", startedAt: "2026-10-01T00:00:01Z" } },
    ],
  },
});

/** A fake T3 (HTTP only) with two threads, and a home whose CLI reaches it. */
async function fakeT3() {
  const one = thread("thread:p:aaaa1111", "grok · one");
  const two = thread("thread:p:cccc3333", "grok · two");
  const details = { [one.id]: detail(one.title, "Report one."), [two.id]: detail(two.title, "Report two.") };
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/orchestration/shell") return res.end(JSON.stringify({ projects: [{ id: "p", title: "game", workspaceRoot: "C:\\game" }], threads: [one, two], archivedThreads: [] }));
    const m = /^\/api\/orchestration\/threads\/(.+)$/.exec(req.url);
    if (m && details[decodeURIComponent(m[1])]) return res.end(JSON.stringify(details[decodeURIComponent(m[1])]));
    res.statusCode = 404;
    res.end(JSON.stringify({ message: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const home = mkdtempSync(path.join(tmpdir(), "gd-read-many-"));
  for (const d of [path.join(home, ".t3", "userdata"), path.join(home, ".t3", "caches"), path.join(home, ".grokbot-dispatcher")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ port: server.address().port }));
  writeFileSync(path.join(home, ".grokbot-dispatcher", "t3-shared.token"), `${TOKEN}\n`);
  return { server, env: cliEnv(home), one, two };
}

describe("read several threads in one call", () => {
  it("collects --thread given more than once for read, as for settle", () => {
    assert.deepEqual(parseArgv(["read", "--bot", "b", "--thread", "a", "--thread", "c"]).lists.thread, ["a", "c"]);
    assert.equal(parseArgv(["read", "--bot", "b", "--thread", "a"]).values.thread, "a", "one is a plain value, as before");
  });

  it("returns each thread's read in one JSON output, in the order given; one thread prints as before", async () => {
    const t3 = await fakeT3();
    try {
      const both = await runCli(["read", "--bot", BOT_ID, "--thread", "aaaa1111", "--thread", "cccc3333", "--role", "assistant", "--last", "1"], t3.env);
      assert.equal(both.json?.ok, true, both.stdout + both.stderr);
      assert.deepEqual([both.json.read, both.json.failed], [2, 0]);
      assert.deepEqual(both.json.threads.map((t) => [t.ok, t.threadId, t.items.map((i) => i.text)]), [
        [true, t3.one.id, ["Report one."]],
        [true, t3.two.id, ["Report two."]],
      ]);
      const one = await runCli(["read", "aaaa1111", "--bot", BOT_ID, "--all"], t3.env);
      assert.equal(one.json.threadId, t3.one.id, "one thread: its read, not a list");
      assert.equal("threads" in one.json, false);
    } finally {
      t3.server.close();
    }
  });

  it("a thread that can't be read doesn't stop the rest; the call says it failed", async () => {
    const t3 = await fakeT3();
    try {
      const out = await runCli(["read", "--bot", BOT_ID, "--thread", "thread:p:zzzz9999", "--thread", "cccc3333"], t3.env);
      assert.equal(out.json?.ok, false, out.stdout + out.stderr);
      assert.notEqual(out.code, 0);
      assert.deepEqual([out.json.read, out.json.failed], [1, 1]);
      assert.equal(out.json.threads[0].ok, false);
      assert.equal(typeof out.json.threads[0].error, "string");
      assert.deepEqual(out.json.threads[1].items.map((i) => i.text), ["go", "Report two."]);
    } finally {
      t3.server.close();
    }
  });
});
