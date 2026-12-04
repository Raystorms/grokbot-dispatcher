import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "node:test";
import { run } from "../lib/cli/commands/update.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { sharedTokenPath, t3UserdataDir, threadUpdatePath } from "../lib/paths.js";
import { redactStrict } from "../lib/redact.js";
import { commandDigest } from "../lib/state/command-keys.js";
import { setBotNotifyConfig } from "../lib/state/notify-config.js";
import { readThreadUpdate } from "../lib/state/thread-update-store.js";
import { upsertThread } from "../lib/state/thread-store.js";
import { updateTakeover } from "../lib/state/takeover-store.js";
import { cliEnv, withHome } from "./cli-env.js";
import { BOT_ID, GROKBOT_WEBHOOK_KEY, GROKBOT_WEBHOOK_URL, OPENBOT_SECRET, OPENBOT_URL, OTHER_BOT_ID, PROJECT_UUID, SESSION_TOKEN, THREAD_ID, THREAD_UUID } from "./fixtures.js";

const BIN = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));
const AT = "2026-11-21T07:00:00.000Z";

async function fixture(fn) {
  const home = mkdtempSync(path.join(tmpdir(), "dispatcher-update-"));
  try {
    await withHome(home, async () => {
      const file = path.join(home, "LATEST.md");
      const image = path.join(home, "progress image.png");
      writeFileSync(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2WQAAAAASUVORK5CYII=", "base64"));
      upsertThread({ bot: BOT_ID, threadId: THREAD_ID, backend: "t3", title: "Lead" });
      setBotNotifyConfig(BOT_ID, { url: GROKBOT_WEBHOOK_URL, key: GROKBOT_WEBHOOK_KEY });
      const live = { id: THREAD_ID, title: "Lead", projectId: PROJECT_UUID, status: "completed", pendingWork: true };
      const calls = [];
      let reads = 0;
      const deps = {
        now: () => Date.parse(AT),
        env: { T3CODE_THREAD_ID: THREAD_UUID },
        openWorker: () => ({ events: { snapshot: async () => {
          reads++;
          return { threads: [live] };
        } } }),
        fetch: async (url, options) => {
          calls.push({ url, headers: options.headers, body: JSON.parse(options.body) });
          return new Response(null, { status: 202 });
        },
      };
      const send = (...args) => run(parseArgv(["update", "--file", file, ...args]), "update", deps);
      const write = (text) => writeFileSync(file, text);
      await fn({ home, file, image, send, write, deps, calls, live, reads: () => reads });
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

it("validates the report and every image before looking up the thread or skipping", () => fixture(async ({ file, write, deps, send, reads }) => {
  await assert.rejects(send(), /--file does not exist/);
  await assert.rejects(run(parseArgv(["update", "--file", "LATEST.md"]), "update", deps), /--file must be an absolute path/);
  write(" \r\n");
  await assert.rejects(send(), /empty/);
  write("Heading\n");
  await assert.rejects(send(), /Line 1/);
  write("Updated: \nContent\n");
  await assert.rejects(send(), /Line 1/);
  write("Updated: 07:00\nNo change\nImages:\n- screenshot.png\n");
  await assert.rejects(send(), /Image 1.*absolute path/);
  write(`Updated: 07:00\nImages:\n${file}.png\n`);
  await assert.rejects(send(), /Image 1.*does not exist/);
  const otherFile = `${file}.txt`;
  writeFileSync(otherFile, "plain text");
  write(`Updated: 07:00\nImages:\n${otherFile}\n`);
  await assert.rejects(send(), /Image 1.*must be a PNG, JPEG, GIF or WebP/);
  const misleadingName = `${file}.png`;
  writeFileSync(misleadingName, "still plain text");
  write(`Updated: 07:00\nImages:\n${misleadingName}\n`);
  await assert.rejects(send(), /Image 1.*must be a PNG, JPEG, GIF or WebP/);
  assert.equal(reads(), 0);
}));

it("exits nonzero and prints one JSON error on a bad file", () => fixture(({ home }) => {
  assert.throws(
    () => execFileSync(process.execPath, [BIN, "update", "--file", "LATEST.md"], { env: cliEnv(home), stdio: "pipe" }),
    (err) => err.status === 1 && JSON.parse(err.stdout).ok === false && /absolute path/.test(JSON.parse(err.stdout).error),
  );
}));


it("sends from the executable using the T3 shell environment and the configured connector", () =>
  fixture(async ({ home, file, write }) => {
    const posts = [];
    const server = createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/api/orchestration/shell") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ threads: [{ id: THREAD_ID, title: "Lead", projectId: PROJECT_UUID, status: "completed" }] }));
      } else if (req.method === "POST" && req.url === "/wake") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        posts.push({ key: req.headers.authorization, payload: JSON.parse(Buffer.concat(chunks)) });
        res.writeHead(202).end();
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address();
      mkdirSync(t3UserdataDir(), { recursive: true });
      writeFileSync(path.join(t3UserdataDir(), "server-runtime.json"), JSON.stringify({ port }));
      writeFileSync(sharedTokenPath(), SESSION_TOKEN);
      setBotNotifyConfig(BOT_ID, { url: `http://127.0.0.1:${port}/wake`, key: GROKBOT_WEBHOOK_KEY });
      write("Updated: 07:00\nOne batch finished.\n");
      const cmd = () => promisify(execFile)(process.execPath, [BIN, "update", "--file", file], {
        env: cliEnv(home, { T3CODE_THREAD_ID: THREAD_UUID }),
      }).then(({ stdout }) => JSON.parse(stdout));
      assert.equal((await cmd()).sent, true);
      assert.equal((await cmd()).reason, "duplicate");
      assert.equal(posts.length, 1);
      assert.equal(posts[0].key, GROKBOT_WEBHOOK_KEY);
      assert.equal(posts[0].payload.update.text, "Updated: 07:00\nOne batch finished.\n");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }));

it("infers the registered owner from the shell and sends the exact dry-run wake while helpers are pending", () =>
  fixture(async ({ file, image, write, send, calls }) => {
    write(`\uFEFFUpdated: 07:00\r\n\r\nImages:\r\nTwo helpers working.\r\nAuthorization: Bearer ${GROKBOT_WEBHOOK_KEY}\r\nImages:\r\n- ${image}\r\n`);
    const preview = await send("--dry-run");
    assert.equal(preview.dryRun, true);
    assert.deepEqual(calls, []);
    assert.deepEqual(readThreadUpdate(THREAD_ID), {});
    const sent = await send();
    assert.deepEqual(sent, { ok: true, bot: BOT_ID, threadId: THREAD_ID, sent: true, jobDone: false });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, GROKBOT_WEBHOOK_URL);
    assert.deepEqual(calls[0].body, preview.payload);
    assert.deepEqual(preview.payload, {
      readNote: "Progress update: the text and image paths are included. No thread read is needed.",
      bot: BOT_ID, threadId: THREAD_ID, title: "Lead", projectId: PROJECT_UUID, at: AT,
      status: "update", reason: "update", readNeeded: false,
      next: "update: post the progress report and images",
      update: {
        file, updated: "07:00", imagePaths: [image], jobDone: false, truncated: false,
        text: `Updated: 07:00\r\n\r\nImages:\r\nTwo helpers working.\r\nAuthorization: [redacted]\r\nImages:\r\n- ${redactStrict(image)}\r\n`,
      },
    });
  }));

it("deduplicates concurrent calls and older timestamps, and skips No change without polling T3", () =>
  fixture(async ({ write, send, calls, reads }) => {
    write("Updated: 07:00\nNo change\n");
    assert.equal((await send()).reason, "no-change");
    assert.equal(reads(), 0);
    write("Updated: 07:00\nHelpers running.\n");
    const results = await Promise.all([send(), send()]);
    assert.equal(results.filter((item) => item.sent).length, 1);
    assert.equal(results.filter((item) => item.reason === "duplicate").length, 1);
    write("Updated: 07:01\nMore progress.\n");
    assert.equal((await send()).sent, true);
    write("Updated: 07:00\nChanged body.\n");
    assert.equal((await send()).reason, "duplicate");
    assert.equal(calls.length, 2);
  }));

it("routes its clipped JOB DONE through OpenBot and stops later calls", () =>
  fixture(async ({ write, send, deps, calls }) => {
    setBotNotifyConfig(BOT_ID, { connector: "openbot", url: OPENBOT_URL, key: OPENBOT_SECRET });
    delete deps.env.T3CODE_THREAD_ID;
    const explicit = ["--bot", BOT_ID, "--thread", THREAD_ID];
    write(`Updated: 07:01\nJOB DONE\n${"Done. ".repeat(2500)}`);
    const preview = await send(...explicit, "--dry-run");
    assert.equal(preview.payload.update.jobDone, true);
    assert.equal(preview.payload.update.truncated, true);
    assert.equal(preview.payload.update.text.length, 8000);
    assert.equal(preview.payload.readNeeded, false);
    assert.equal((await send(...explicit)).jobDone, true);
    assert.equal(calls[0].url, OPENBOT_URL);
    assert.deepEqual(calls[0].body, { type: "grokbot-dispatcher.wake.v1", occurredAt: AT, data: preview.payload });
    write("Updated: 07:02\nA later report\n");
    assert.equal((await send(...explicit)).reason, "job-done");
    assert.equal(calls.length, 1);
  }));

it("holds snoozed or taken-over threads and allows the same report after the hold lifts", () =>
  fixture(async ({ write, send, live, calls }) => {
    write("Updated: 07:01\nJOB DONE\n");
    live.snoozedUntil = "2026-12-01T00:00:00Z";
    assert.equal((await send()).reason, "snoozed");
    assert.equal((await send("--dry-run")).reason, "snoozed");
    delete live.snoozedUntil;
    updateTakeover(THREAD_ID, () => ({ state: "paused" }));
    assert.equal((await send()).reason, "taken-over");
    assert.equal(calls.length, 0);
    assert.deepEqual(readThreadUpdate(THREAD_ID), {});
    updateTakeover(THREAD_ID, () => null);
    assert.equal((await send()).sent, true);
  }));

it("requires a registered lead and checks explicit ownership", () => fixture(async ({ write, send, deps, reads }) => {
  write("Updated: 07:00\nContent\n");
  await assert.rejects(send("--bot", OTHER_BOT_ID), /does not own/);
  await assert.rejects(send("--thread", "th_unknown"), /registered T3 thread/);
  delete deps.env.T3CODE_THREAD_ID;
  await assert.rejects(send(), /requires a T3 thread/);
  assert.equal(reads(), 0);
}));

it("fails loudly when delivery is uncertain and reserves that timestamp across later updates", () =>
  fixture(async ({ write, send, deps, calls }) => {
    const fetch = deps.fetch;
    deps.fetch = async () => { throw new Error("closed connection"); };
    write("Updated: 07:00\nContent\n");
    await assert.rejects(send(), /Update wake failed.*delivery unknown/);
    assert.equal((await send()).reason, "delivery-unknown");
    deps.fetch = fetch;
    write("Updated: 07:01\nMore progress.\n");
    assert.equal((await send()).sent, true);
    write("Updated: 07:00\nContent\n");
    assert.equal((await send()).reason, "delivery-unknown");
    assert.equal(calls.length, 1);
  }));

it("fails closed when the saved update receipt is corrupt or has the wrong shape", () =>
  fixture(async ({ write, send, reads }) => {
    // Write a malformed receipt on purpose to exercise the normal reader's recovery behavior.
    const receipt = threadUpdatePath(commandDigest(THREAD_ID));
    mkdirSync(path.dirname(receipt), { recursive: true });
    write("Updated: 07:00\nContent\n");
    for (const malformed of ["{", "null", "[]"]) {
      writeFileSync(receipt, malformed);
      await assert.rejects(send(), /Thread update receipt is unreadable/);
    }
    assert.equal(reads(), 0);
  }));
