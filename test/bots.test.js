// Bots known by their Grok Bot agent ID (lib/state/bots.js, lib/cli/bot-flags.js): the ID keys everything, the
// display name is kept once and only shown (thread titles, threads/sessions output), and a rename is `--bot-name`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { botDisplayName, botLabel, botWorktreeTag, isBotId, parseBotId, readBots, setBotName, validateBotName } from "../lib/state/bots.js";
import { applyBotFlags } from "../lib/cli/bot-flags.js";
import { botTitle, titleNameFor } from "../lib/thread-title.js";
import { findBotConfig, readNotifyConfig } from "../lib/state/notify-config.js";
import { appendThreadRecord, readThreadLog } from "../lib/state/thread-log.js";
import { recordSentMessage, sentByThread } from "../lib/state/sent-log.js";
import { listBotWorktrees } from "../lib/worktree/paths.js";
import { cliEnv, withHome } from "./cli-env.js";
import { BOT_ID, BOT_TAG, OTHER_BOT_ID } from "./fixtures.js";

const BIN = fileURLToPath(new URL("../bin/grokbot-dispatcher.mjs", import.meta.url));

function tempHome() {
  const home = mkdtempSync(path.join(tmpdir(), "gd-bots-"));
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  return home;
}

function cli(home, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: cliEnv(home), encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
      resolve({ code: error ? error.code : 0, json: JSON.parse(stdout.trim().split("\n").pop()) });
    });
  });
}

describe("agent IDs", () => {
  it("--bot takes a UUID in any case and keeps it lower-case; anything else is bot-id-invalid with how to migrate", () => {
    assert.equal(parseBotId(` ${BOT_ID.toUpperCase()} `), BOT_ID);
    assert.equal(isBotId(BOT_ID), true);
    for (const bad of ["CoreBot", "", undefined, BOT_ID.slice(0, 35), `${BOT_ID}0`, BOT_ID.replace(/-/g, "")]) {
      assert.throws(() => parseBotId(bad), (e) => e.code === "bot-id-invalid" && /bot migrate --name/.test(e.hint), String(bad));
    }
  });

  it("applyBotFlags checks --bot in place and keeps --bot-name; --bot-name alone is refused", async () => {
    await withHome(tempHome(), () => {
      const parsed = { values: { bot: BOT_ID.toUpperCase(), "bot-name": "CoreBot" } };
      assert.deepEqual(applyBotFlags(parsed), { name: "CoreBot", previous: null, changed: true });
      assert.equal(parsed.values.bot, BOT_ID);
      assert.equal(applyBotFlags({ values: { bot: BOT_ID } }), null, "no --bot-name: nothing kept");
      assert.throws(() => applyBotFlags({ values: { "bot-name": "CoreBot" } }), /--bot-name needs --bot <id>/);
      assert.throws(() => applyBotFlags({ values: { bot: BOT_ID, "bot-name": "a\nb" } }), (e) => e.code === "bot-name-invalid");
      assert.equal(botDisplayName(BOT_ID), "CoreBot", "a bad name changed nothing");
    });
  });
});

describe("display names", () => {
  it("are kept once per bot; a rename is the same call with the new name, and an unchanged one writes nothing", async () => {
    await withHome(tempHome(), () => {
      assert.equal(botDisplayName(BOT_ID), null);
      assert.equal(botLabel(BOT_ID), BOT_ID, "no name: shown by its ID");
      assert.deepEqual(setBotName(BOT_ID, " CoreBot "), { name: "CoreBot", previous: null, changed: true });
      assert.deepEqual(setBotName(BOT_ID.toUpperCase(), "CoreBot"), { name: "CoreBot", previous: "CoreBot", changed: false });
      assert.deepEqual(setBotName(BOT_ID, "Core Bot 2"), { name: "Core Bot 2", previous: "CoreBot", changed: true });
      setBotName(OTHER_BOT_ID, "CoreBot");
      // Two bots may share a name: they are told apart by ID.
      assert.deepEqual(Object.fromEntries(Object.entries(readBots()).map(([id, e]) => [id, e.name])), { [BOT_ID]: "Core Bot 2", [OTHER_BOT_ID]: "CoreBot" });
    });
  });

  it("a name is 1-64 characters with no line break and no title separator", () => {
    assert.equal(validateBotName("  Kit Bot (test)  "), "Kit Bot (test)");
    for (const bad of ["", " ", "x".repeat(65), "a\nb", "a\tb", "Kit · Bot", "Kit·Bot"]) {
      assert.throws(() => validateBotName(bad), (e) => e.code === "bot-name-invalid", JSON.stringify(bad));
    }
  });

  it("thread titles start with the display name, never the ID; a bot with none can't title a new thread", () => {
    assert.equal(botTitle("CoreBot", "Fix tests"), "CoreBot · Fix tests");
    assert.equal(botTitle("CoreBot", "corebot · Fix tests"), "corebot · Fix tests", "not prefixed twice");
    assert.equal(botTitle("Core Bot 2", "CoreBot · Fix tests"), "Core Bot 2 · CoreBot · Fix tests", "a renamed bot's new name goes in front");
    assert.equal(titleNameFor(BOT_ID, "CoreBot"), "CoreBot");
    assert.throws(() => titleNameFor(BOT_ID, null), (e) => e.code === "bot-name-missing" && e.message.includes(BOT_ID) && /--bot-name/.test(e.message));
  });

  it("worktrees are named after the first 8 characters of the ID unless the bot kept a tag (its old name)", async () => {
    await withHome(tempHome(), () => {
      assert.equal(botWorktreeTag(BOT_ID), BOT_TAG);
      const lines = [{ path: "/dev/app" }, { path: `/dev/app-wt-${BOT_TAG}-1` }, { path: "/dev/app-wt-CoreBot-2" }];
      assert.deepEqual(listBotWorktrees(lines, "/dev/app", botWorktreeTag(BOT_ID)).map((w) => w.index), [1]);
      // A rename never changes the tag.
      setBotName(BOT_ID, "Renamed");
      assert.equal(botWorktreeTag(BOT_ID), BOT_TAG);
    });
  });
});

describe("lookup by ID", () => {
  it("the bot's files, webhook entry and sent messages are all found by its ID", async () => {
    const home = tempHome();
    const dir = path.join(home, ".grokbot-dispatcher");
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({ bots: { [BOT_ID]: { url: "https://hooks.example.com/a", key: "k", header: "Authorization" } } }));
    await withHome(home, () => {
      appendThreadRecord(BOT_ID, { threadId: "th_1", backend: "t3", title: "CoreBot · x", createdAt: "2026-10-01T00:00:00Z" });
      recordSentMessage(BOT_ID, "th_1", "m_1");
      assert.deepEqual(readThreadLog(BOT_ID).map((r) => r.threadId), ["th_1"]);
      assert.equal(readThreadLog(OTHER_BOT_ID).length, 0);
      const config = readNotifyConfig();
      assert.equal(findBotConfig(config, BOT_ID).url, "https://hooks.example.com/a");
      assert.equal(findBotConfig(config, BOT_ID.toUpperCase()).url, "https://hooks.example.com/a", "any case");
      assert.equal(findBotConfig(config, OTHER_BOT_ID), null);
      assert.equal(sentByThread("th_1").messages.get("m_1"), BOT_ID, "read's `from` is the bot's ID");
    });
  });
});

describe("the CLI with --bot <id> and --bot-name", () => {
  it("any command keeps --bot-name; a second one renames the bot; threads --bot shows the name", async () => {
    const home = tempHome();
    const dir = path.join(home, ".grokbot-dispatcher");
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({ bots: { [BOT_ID]: { url: "https://hooks.example.com/secret-path", key: "k-secret-value", header: "Authorization" } } }));
    const first = await cli(home, ["notify", "list", "--bot", BOT_ID.toUpperCase(), "--bot-name", "CoreBot"]);
    assert.equal(first.json.ok, true);
    assert.deepEqual(first.json.bots.map((b) => [b.bot, b.name]), [[BOT_ID, "CoreBot"]]);
    assert.doesNotMatch(JSON.stringify(first.json), /secret-path|k-secret-value/);
    const renamed = await cli(home, ["bot", "list", "--bot", BOT_ID, "--bot-name", "GuideBot"]);
    assert.deepEqual(renamed.json.bots, [{ id: BOT_ID, name: "GuideBot", webhook: true, threads: 0 }]);
    assert.deepEqual(renamed.json.legacy, []);
    const bad = await cli(home, ["bot", "list", "--bot", BOT_ID, "--bot-name", "Guide · Bot"]);
    assert.equal(bad.json.code, "bot-name-invalid");
    await withHome(home, () => assert.equal(botDisplayName(BOT_ID), "GuideBot"));
  });
});
