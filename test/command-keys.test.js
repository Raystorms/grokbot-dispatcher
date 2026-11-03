// `--key` on send and launch (lib/state/command-keys.js): a retry with the same key replays the first attempt's
// output instead of sending again; other content under it is refused; an attempt whose outcome is unknown makes the
// retry look first.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  KEY_PENDING_MS,
  KEY_TTL_MS,
  claimKey,
  commandDigest,
  dropKey,
  finishKey,
  markKeyUnknown,
  noteKey,
  parseCommandKey,
  readKey,
} from "../lib/state/command-keys.js";

const fresh = () => ({ file: path.join(mkdtempSync(path.join(tmpdir(), "gd-keys-")), "command-keys.json") });
const T0 = Date.parse("2026-10-23T09:00:00.000Z");

describe("command keys", () => {
  it("takes plain keys and refuses the rest", () => {
    assert.equal(parseCommandKey(" fix-tests:2 "), "fix-tests:2");
    for (const bad of ["", "-x", "a b", "x".repeat(101)]) assert.throws(() => parseCommandKey(bad), /Invalid --key/);
  });

  it("claims once, replays the result, and refuses the key for other content or another command", () => {
    const deps = { ...fresh(), now: () => T0 };
    const digest = commandDigest("send", "th_1", "Run the tests");
    assert.deepEqual(claimKey({ bot: "CoreBot", key: "k1", command: "send", digest }, deps), { claimed: true });
    finishKey("CoreBot", "k1", { ok: true, messageId: "m1", landed: "started" }, deps);
    // The same bot under another case, same key and content: the first output.
    assert.deepEqual(claimKey({ bot: "corebot", key: "k1", command: "send", digest }, deps), { replay: { ok: true, messageId: "m1", landed: "started" } });
    assert.throws(() => claimKey({ bot: "CoreBot", key: "k1", command: "send", digest: commandDigest("send", "th_1", "Other") }, deps), (e) => e.code === "command-key-reused");
    assert.throws(() => claimKey({ bot: "CoreBot", key: "k1", command: "launch", digest }, deps), (e) => e.code === "command-key-reused" && /\(send\)/.test(e.message));
    // Keys are per bot.
    assert.deepEqual(claimKey({ bot: "GuideBot", key: "k1", command: "send", digest }, deps), { claimed: true });
  });

  it("a running attempt refuses a retry; a stale or unknown one hands the retry what it noted; a dropped one is free", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now };
    const req = { bot: "CoreBot", key: "k2", command: "send", digest: "d" };
    claimKey(req, deps);
    noteKey("CoreBot", "k2", { messageId: "m9" }, deps);
    assert.throws(() => claimKey(req, deps), (e) => e.code === "command-key-unfinished" && /still running/.test(e.message));
    now += KEY_PENDING_MS + 1;
    assert.deepEqual(claimKey(req, deps).unsure.messageId, "m9");
    markKeyUnknown("CoreBot", "k2", deps);
    assert.equal(claimKey(req, deps).unsure.state, "unknown");
    dropKey("CoreBot", "k2", deps);
    assert.equal(readKey("CoreBot", "k2", deps), null);
    assert.deepEqual(claimKey(req, deps), { claimed: true });
  });

  it("keys expire after a week", () => {
    let now = T0;
    const deps = { ...fresh(), now: () => now };
    const req = { bot: "CoreBot", key: "k3", command: "send", digest: "d" };
    claimKey(req, deps);
    finishKey("CoreBot", "k3", { ok: true }, deps);
    now += KEY_TTL_MS + 1;
    assert.deepEqual(claimKey(req, deps), { claimed: true });
  });
});
