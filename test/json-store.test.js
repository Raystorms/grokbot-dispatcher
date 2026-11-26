import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileIdentity, readJsonCached, readJsonSafe, updateJsonFile, withFileLock, writeAtomic, writeJsonAtomic } from "../lib/json-store.js";
import { readAutoResumeOptOuts } from "../lib/state/auto-resume-store.js";
import { readNotifyState } from "../lib/state/notify-state-store.js";
import { readTakeovers } from "../lib/state/takeover-store.js";
import { readActiveWorktreeClaims } from "../lib/state/worktree-claims.js";
import { readWorktreeOptions } from "../lib/state/worktree-options.js";
import { readSentLog } from "../lib/state/sent-log.js";
import { readReadState } from "../lib/state/read-state-store.js";
import { botThreads } from "../lib/state/thread-store.js";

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
  it("parallel grokbot-dispatcher processes lose no sent-log, thread-store or read-state record", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const files = {
      sentLogFile: path.join(dir, "TestBot.sent.json"),
      dir,
      readStateFile: path.join(dir, "TestBot.read.json"),
    };
    const WRITERS = 16;
    const PER = 8;
    const code = `
      const { recordSentMessage } = await import(${JSON.stringify(LIB("state/sent-log.js"))});
      const { upsertThread } = await import(${JSON.stringify(LIB("state/thread-store.js"))});
      const { saveReadCursor } = await import(${JSON.stringify(LIB("state/read-state-store.js"))});
      const [w, per, files] = [Number(process.argv[1]), Number(process.argv[2]), JSON.parse(process.argv[3])];
      for (let i = 0; i < per; i++) {
        const thread = "t" + (i % 2);
        recordSentMessage("TestBot", thread, "m-" + w + "-" + i, files);
        upsertThread({ bot: "TestBot", threadId: "th-" + w + "-" + i, title: "x" }, files);
        saveReadCursor("TestBot", "r-" + w + "-" + i, { itemId: "i", position: i }, files);
      }`;
    await Promise.all(Array.from({ length: WRITERS }, (_, w) => runNode(code, [String(w), String(PER), JSON.stringify(files)])));

    const sent = readSentLog("TestBot", files).threads;
    const messages = [...(sent.t0?.messages ?? []), ...(sent.t1?.messages ?? [])];
    assert.equal(messages.length, WRITERS * PER, "every sent record kept");
    assert.equal(new Set(messages).size, WRITERS * PER);
    assert.equal(botThreads("TestBot", files).length, WRITERS * PER, "every thread record kept");
    assert.equal(Object.keys(readReadState("TestBot", files).readAt).length, WRITERS * PER, "every read kept");
    assert.deepEqual(readdirSync(dir).filter((n) => /\.(lock|tmp)$/.test(n)), [], "no lock or temp files left");
  });

  it("skips the write when fn does not change the data", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const file = path.join(dir, "noop.json");
    writeJsonAtomic(file, { a: 1 });
    // Set the file's time well back: two writes in one tick of a coarse kernel clock (Linux) have the same mtime.
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    const before = statSync(file).mtimeMs;
    updateJsonFile(file, () => {});
    assert.equal(statSync(file).mtimeMs, before, "mtime unchanged when data unchanged");
    updateJsonFile(file, (d) => { d.b = 2; });
    assert.ok(statSync(file).mtimeMs > before, "mtime updated when data changes");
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
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    assert.equal(withFileLock(file, () => 2, { lockWaitMs: 50 }), 2);
  });

  it("treats an empty lock older than 1 s as stale (crash between open and write)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const file = path.join(dir, "empty-lock.json");
    writeFileSync(`${file}.lock`, "", "utf8");
    // Back-date the mtime so it looks like it has been sitting there.
    const stale = new Date(Date.now() - 2_000);
    utimesSync(`${file}.lock`, stale, stale);
    // Should break the empty stale lock and succeed.
    assert.equal(withFileLock(file, () => 42, { lockWaitMs: 50 }), 42);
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

  it("a durable write gives the same file (mode included) and leaves no temp file, also when it fails", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const file = path.join(dir, "k.token");
    writeAtomic(file, "one\n", { durable: true, mode: 0o600 });
    assert.equal(readFileSync(file, "utf8"), "one\n");
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.throws(() => writeAtomic(file, "two\n", { durable: true, renameSync: () => { throw Object.assign(new Error("nope"), { code: "ENOSPC" }); } }), /nope/);
    assert.equal(readFileSync(file, "utf8"), "one\n");
    assert.deepEqual(readdirSync(dir), ["k.token"]);
  });
});

describe("readJsonSafe / writeJsonAtomic", () => {
  it("reads a missing file as empty() and a damaged one as corrupt() (default empty), never throwing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const file = path.join(dir, "a.json");
    assert.equal(readJsonSafe(file), null);
    assert.deepEqual(readJsonSafe(file, () => ({ x: [] })), { x: [] });
    for (const text of ["", "{not json", '{"a":']) {
      writeFileSync(file, text, "utf8");
      assert.deepEqual(readJsonSafe(file, () => ({})), {});
      assert.equal(readJsonSafe(file, () => "missing", { corrupt: () => "corrupt" }), "corrupt");
    }
    // A directory where the file should be: unreadable, so corrupt.
    assert.equal(readJsonSafe(dir, () => "missing", { corrupt: () => "corrupt" }), "corrupt");
    writeFileSync(file, "null", "utf8");
    assert.equal(readJsonSafe(file, () => "missing"), null);
  });

  it("writes JSON that reads back, pretty or compact, and passes write options through", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const file = path.join(dir, "b.json");
    const data = { threads: { th_1: { status: "done" } }, n: 2 };
    writeJsonAtomic(file, data);
    assert.deepEqual(readJsonSafe(file), data);
    // The same bytes the call sites wrote before (people read and hand-edit these files).
    assert.equal(readFileSync(file, "utf8"), `${JSON.stringify(data)}\n`);
    let tmpSeen = null;
    let renamed = 0;
    const { renameSync } = process.getBuiltinModule("node:fs");
    writeJsonAtomic(file, data, {
      pretty: true,
      mode: 0o600,
      beforeRename: (tmp) => (tmpSeen = tmp),
      renameSync: (a, b) => (renamed++, renameSync(a, b)),
    });
    assert.deepEqual(readJsonSafe(file), data);
    assert.equal(readFileSync(file, "utf8"), `${JSON.stringify(data, null, 2)}\n`);
    assert.ok(tmpSeen && tmpSeen !== file);
    assert.equal(renamed, 1);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), ["b.json"]);
  });

  it("state readers return their empty value for a missing, damaged, null or wrong-shaped file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const file = path.join(dir, "state.json");
    const now = Date.parse("2026-01-01T00:00:00Z");
    const readers = {
      sentLog: [() => readSentLog("TestBot", { sentLogFile: file }), { threads: {} }],
      takeovers: [() => readTakeovers({ takeoverFile: file }), { threads: {} }],
      claims: [() => readActiveWorktreeClaims("TestBot", now, { claimsFile: file }), []],
      worktreeOptions: [() => readWorktreeOptions("TestBot", { worktreeOptionsFile: file }), {}],
    };
    const cases = { missing: null, empty: "", damaged: "{oops", null: "null", array: "[1]", number: "7", wrongShape: '{"threads":5,"claims":{},"worktrees":"x"}' };
    for (const [name, text] of Object.entries(cases)) {
      if (text === null) assert.equal(existsSync(file), false);
      else writeFileSync(file, text, "utf8");
      for (const [reader, [read, empty]] of Object.entries(readers)) {
        assert.deepEqual(read(), empty, `${reader} on ${name}`);
      }
    }
    // Auto-resume opt-outs: missing or empty-shaped reads as none; an unreadable file as null (arm nothing).
    const optOuts = () => readAutoResumeOptOuts({ autoResumeFile: file });
    writeFileSync(file, "null", "utf8");
    assert.deepEqual(optOuts(), {});
    writeFileSync(file, "[1]", "utf8");
    assert.deepEqual(optOuts(), {});
    writeFileSync(file, "{oops", "utf8");
    assert.equal(optOuts(), null);
    writeFileSync(file, "", "utf8");
    assert.equal(optOuts(), null);
    assert.deepEqual(readAutoResumeOptOuts({ autoResumeFile: path.join(dir, "none.json") }), {});
  });

  it("state readers return what a valid file holds", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const file = (n) => path.join(dir, n);
    const at = "2026-01-01T00:00:00.000Z";
    writeJsonAtomic(file("sent.json"), { threads: { th_1: { messages: ["m1"] } } });
    assert.deepEqual(readSentLog("TestBot", { sentLogFile: file("sent.json") }), { threads: { th_1: { messages: ["m1"] } } });
    writeJsonAtomic(file("takeover.json"), { threads: { th_1: { state: "paused" } } });
    assert.deepEqual(readTakeovers({ takeoverFile: file("takeover.json") }), { threads: { th_1: { state: "paused" } } });
    writeJsonAtomic(file("claims.json"), { claims: [{ path: "/w/a", claimedAt: at }] });
    assert.deepEqual(readActiveWorktreeClaims("TestBot", Date.parse(at) + 1000, { claimsFile: file("claims.json") }), [{ path: "/w/a", claimedAt: at }]);
    writeJsonAtomic(file("options.json"), { worktrees: { "/w/a": { skipLfs: true } } });
    assert.deepEqual(readWorktreeOptions("TestBot", { worktreeOptionsFile: file("options.json") }), { "/w/a": { skipLfs: true } });
    writeJsonAtomic(file("resume.json"), { threads: { th_1: { off: true, at } } });
    assert.deepEqual(readAutoResumeOptOuts({ autoResumeFile: file("resume.json") }), { th_1: { off: true, at } });
  });

  it("readNotifyState tells a missing file from a damaged one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-store-"));
    const stateFile = path.join(dir, "notify-state.json");
    assert.deepEqual(readNotifyState({ stateFile }), { exists: false, state: { version: 1, threads: {} } });
    for (const text of ["{oops", "", "null"]) {
      writeFileSync(stateFile, text, "utf8");
      // Damaged: catch up only on states newer than its last write.
      const mtime = statSync(stateFile).mtime.toISOString();
      assert.deepEqual(readNotifyState({ stateFile }), { exists: true, state: { version: 1, createdAt: mtime, threads: {} } }, text);
    }
    const createdAt = "2026-01-01T00:00:00.000Z";
    writeJsonAtomic(stateFile, { version: 1, createdAt, threads: { th_1: { status: "done" } }, finalWatch: ["th_1", 3] }, { pretty: true });
    const { exists, state } = readNotifyState({ stateFile });
    assert.equal(exists, true);
    assert.equal(state.createdAt, createdAt);
    assert.deepEqual(state.threads, { th_1: { status: "done" } });
    assert.deepEqual(state.finalWatch, ["th_1"]);
  });
});

describe("readJsonCached", () => {
  it("keeps the parse until the file is replaced, and never keeps a missing file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-json-cached-"));
    const file = path.join(dir, "state.json");
    const cache = new Map();
    let reads = 0;
    const read = (f) => {
      reads++;
      return readJsonSafe(f, () => ({ n: 0 }));
    };

    const missing = readJsonCached(cache, file, read);
    assert.deepEqual(missing, { id: null, data: { n: 0 } });
    assert.equal(fileIdentity(file), null);
    readJsonCached(cache, file, read);
    assert.equal(reads, 2);
    assert.equal(cache.size, 0);

    writeJsonAtomic(file, { n: 1 });
    const first = readJsonCached(cache, file, read);
    assert.deepEqual(first.data, { n: 1 });
    assert.equal(first.id, fileIdentity(file));
    assert.equal(readJsonCached(cache, file, read), first);
    assert.equal(reads, 3);

    writeJsonAtomic(file, { n: 22 });
    const second = readJsonCached(cache, file, read);
    assert.notEqual(second, first);
    assert.deepEqual(second.data, { n: 22 });
    assert.equal(reads, 4);
  });
});
