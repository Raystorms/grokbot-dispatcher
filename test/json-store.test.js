import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { updateJsonFile, withFileLock, writeAtomic } from "../lib/json-store.js";
import { readSentLog } from "../lib/sent-log.js";
import { readThreadLog } from "../lib/thread-log.js";
import { readReadState } from "../lib/thread-read.js";

const LIB = (name) => pathToFileURL(path.join(import.meta.dirname, "..", "lib", name)).href;

function runNode(code, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(`writer exited ${c}: ${err}`))));
  });
}

describe("json store", () => {
  it("parallel grokbot-dispatcher processes lose no sent-log, thread-log or read-state record", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const files = {
      sentLogFile: path.join(dir, "TestBot.sent.json"),
      threadLogFile: path.join(dir, "TestBot.threads.json"),
      readStateFile: path.join(dir, "TestBot.read.json"),
    };
    const WRITERS = 16;
    const PER = 8;
    const code = `
      const { recordSentMessage } = await import(${JSON.stringify(LIB("sent-log.js"))});
      const { appendThreadRecord } = await import(${JSON.stringify(LIB("thread-log.js"))});
      const { saveReadCursor } = await import(${JSON.stringify(LIB("thread-read.js"))});
      const [w, per, files] = [Number(process.argv[1]), Number(process.argv[2]), JSON.parse(process.argv[3])];
      for (let i = 0; i < per; i++) {
        const thread = "t" + (i % 2);
        recordSentMessage("TestBot", thread, "m-" + w + "-" + i, files);
        appendThreadRecord("TestBot", { threadId: "th-" + w + "-" + i, title: "x" }, files);
        saveReadCursor("TestBot", "r-" + w + "-" + i, { itemId: "i", position: i }, files);
      }`;
    await Promise.all(Array.from({ length: WRITERS }, (_, w) => runNode(code, [String(w), String(PER), JSON.stringify(files)])));

    const sent = readSentLog("TestBot", files).threads;
    const messages = [...(sent.t0?.messages ?? []), ...(sent.t1?.messages ?? [])];
    assert.equal(messages.length, WRITERS * PER, "every sent record kept");
    assert.equal(new Set(messages).size, WRITERS * PER);
    assert.equal(readThreadLog("TestBot", files).length, WRITERS * PER, "every thread record kept");
    assert.equal(Object.keys(readReadState("TestBot", files).readAt).length, WRITERS * PER, "every read kept");
    assert.deepEqual(readdirSync(dir).filter((n) => /\.(lock|tmp)$/.test(n)), [], "no lock or temp files left");
  });

  it("refuses to overwrite a file it cannot parse instead of wiping its records", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const file = path.join(dir, "x.json");
    writeFileSync(file, "{ not json", "utf8");
    assert.throws(() => updateJsonFile(file, (d) => (d.a = 1)), /not valid JSON/);
    assert.equal(existsSync(`${file}.lock`), false, "lock released");
  });

  it("breaks a lock left by a crashed process and waits for a live one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const file = path.join(dir, "y.json");
    writeFileSync(`${file}.lock`, "", "utf8");
    assert.throws(() => withFileLock(file, () => 1, { lockWaitMs: 50 }), /locked by another grokbot-dispatcher process/);
    // An old lock (mtime past LOCK_STALE_MS) is taken over.
    const { utimesSync } = process.getBuiltinModule("node:fs");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    assert.equal(withFileLock(file, () => 2, { lockWaitMs: 50 }), 2);
  });

  it("retries a rename Windows refuses for a moment and cleans up the temp file when it can't", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const file = path.join(dir, "z.json");
    let calls = 0;
    const { renameSync } = process.getBuiltinModule("node:fs");
    writeAtomic(file, "1", {
      renameSync: (a, b) => {
        if (++calls < 3) throw Object.assign(new Error("busy"), { code: "EPERM" });
        renameSync(a, b);
      },
    });
    assert.equal(calls, 3);
    assert.throws(() => writeAtomic(file, "2", { renameSync: () => { throw Object.assign(new Error("nope"), { code: "ENOSPC" }); } }), /nope/);
    assert.deepEqual(readdirSync(dir), ["z.json"]);
  });
});
