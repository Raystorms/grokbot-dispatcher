import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_KEY_HEADER,
  describeBotConfig,
  findBotConfig,
  parseNotifyConfig,
  readNotifyConfig,
  removeBotNotifyConfig,
  setBotNotifyConfig,
  stripHeaderPrefix,
  validateHeaderName,
  validateWebhookUrl,
} from "../lib/state/notify-config.js";
import { parseArgv } from "../lib/cli/parse-args.js";

function tmpDeps() {
  const dir = mkdtempSync(path.join(tmpdir(), "gd-notifycfg-"));
  return { configFile: path.join(dir, "notify.json"), secureSecretFile: () => {} };
}

describe("notify config", () => {
  it("parses entries, defaults the header, drops invalid ones", () => {
    const cfg = parseNotifyConfig(
      JSON.stringify({
        bots: {
          CoreBot: { url: "https://hooks.example/abc", key: "Bearer xyz" },
          ScribeBot: { url: "http://insecure.example", key: "k" },
          CheckBot: { url: "https://ok.example", key: "" },
          KitBot: { url: "https://ok.example", key: "k", header: "X-Webhook-Key" },
        },
      }),
    );
    assert.deepEqual(Object.keys(cfg.bots).sort(), ["CoreBot", "KitBot"]);
    assert.equal(cfg.bots.CoreBot.header, DEFAULT_KEY_HEADER);
    assert.equal(cfg.bots.CoreBot.key, "Bearer xyz");
    assert.equal(cfg.bots.KitBot.header, "X-Webhook-Key");
    assert.deepEqual(parseNotifyConfig("not json"), { bots: {} });
  });

  it("strips a pasted '<header>: ' prefix when it matches the header, case-insensitively", () => {
    assert.equal(stripHeaderPrefix("Authorization: Bearer abc", "Authorization"), "Bearer abc");
    assert.equal(stripHeaderPrefix("authorization:Bearer abc", "Authorization"), "Bearer abc");
    assert.equal(stripHeaderPrefix("AUTHORIZATION :   Bearer abc", "authorization"), "Bearer abc");
    assert.equal(stripHeaderPrefix("X-Webhook-Key: s3cret", "x-webhook-key"), "s3cret");
    // bare values, other header names and mid-value colons are untouched
    assert.equal(stripHeaderPrefix("Bearer abc", "Authorization"), "Bearer abc");
    assert.equal(stripHeaderPrefix("X-Other: abc", "Authorization"), "X-Other: abc");
    assert.equal(stripHeaderPrefix("abc:def", "Authorization"), "abc:def");
    assert.equal(stripHeaderPrefix("Bearer Authorization: x", "Authorization"), "Bearer Authorization: x");
    assert.throws(() => stripHeaderPrefix("Authorization:", "Authorization"), /empty/);
  });

  it("set accepts the full header line or the bare value and saves the same key", () => {
    const deps = tmpDeps();
    // Raw reads on purpose: readNotifyConfig strips the prefix on load too, so only the file shows what set saved.
    setBotNotifyConfig("CoreBot", { url: "https://hooks.example/a", key: "Authorization: Bearer topsecret" }, deps);
    assert.equal(JSON.parse(readFileSync(deps.configFile, "utf8")).bots.CoreBot.key, "Bearer topsecret");
    setBotNotifyConfig("CoreBot", { url: "https://hooks.example/a", key: "Bearer topsecret" }, deps);
    assert.equal(JSON.parse(readFileSync(deps.configFile, "utf8")).bots.CoreBot.key, "Bearer topsecret");
    setBotNotifyConfig("KitBot", { url: "https://hooks.example/b", key: "x-key: abc", header: "X-Key" }, deps);
    assert.equal(readNotifyConfig(deps).bots.KitBot.key, "abc");
    // a prefix naming a different header is kept as part of the value
    setBotNotifyConfig("ScribeBot", { url: "https://hooks.example/c", key: "Authorization: abc", header: "X-Key" }, deps);
    assert.equal(readNotifyConfig(deps).bots.ScribeBot.key, "Authorization: abc");
  });

  it("set errors never include the key", () => {
    const deps = tmpDeps();
    assert.throws(
      () => setBotNotifyConfig("CoreBot", { url: "https://hooks.example/a", key: "Authorization:" }, deps),
      (e) => /empty/.test(e.message),
    );
  });

  it("loads configs already saved with the full header line", () => {
    const cfg = parseNotifyConfig(
      JSON.stringify({
        bots: {
          CoreBot: { url: "https://hooks.example/abc", key: "Authorization: Bearer xyz" },
          KitBot: { url: "https://ok.example", key: "x-webhook-key: k", header: "X-Webhook-Key" },
          ScribeBot: { url: "https://ok.example", key: "Authorization:" },
        },
      }),
    );
    assert.equal(cfg.bots.CoreBot.key, "Bearer xyz");
    assert.equal(cfg.bots.KitBot.key, "k");
    assert.equal(cfg.bots.ScribeBot, undefined);
  });

  it("matches bot names case-insensitively", () => {
    const cfg = { bots: { CoreBot: { url: "https://a", key: "k", header: "Authorization" } } };
    assert.ok(findBotConfig(cfg, "corebot"));
    assert.equal(findBotConfig(cfg, "scribebot"), null);
  });

  it("validates url and header name", () => {
    assert.throws(() => validateWebhookUrl("ftp://x"), /https/);
    assert.throws(() => validateWebhookUrl(""), /empty/);
    assert.throws(() => validateHeaderName("Bad Header"), /Invalid header/);
    assert.equal(validateHeaderName(undefined), "Authorization");
  });

  it("set/remove round-trip and describe never exposes the key or path", () => {
    const deps = tmpDeps();
    const out = setBotNotifyConfig("CoreBot", { url: "https://hooks.example/secret-path?t=1", key: "Bearer topsecret" }, deps);
    assert.deepEqual(out, { bot: "CoreBot", configured: true, urlHost: "hooks.example", header: "Authorization", keySet: true });
    assert.ok(!JSON.stringify(out).includes("topsecret"));
    assert.ok(!JSON.stringify(out).includes("secret-path"));
    setBotNotifyConfig("corebot", { url: "https://hooks.example/2", key: "k2", header: "X-Key" }, deps);
    // Raw read on purpose: the reader drops unusable entries, so only the file shows no second key was written.
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(deps.configFile, "utf8")).bots), ["CoreBot"]);
    assert.equal(readNotifyConfig(deps).bots.CoreBot.header, "X-Key");
    assert.equal(removeBotNotifyConfig("COREBOT", deps), true);
    assert.deepEqual(readNotifyConfig(deps).bots, {});
    assert.deepEqual(describeBotConfig("x", null), { bot: "x", configured: false });
  });

  it("reads what is on disk now: a changed, emptied or removed file shows at the next read, and a caller's changes stay its own", () => {
    const deps = tmpDeps();
    assert.deepEqual(readNotifyConfig(deps).bots, {}, "no file");
    setBotNotifyConfig("CoreBot", { url: "https://hooks.example/1", key: "k1" }, deps);
    const first = readNotifyConfig(deps);
    assert.equal(first.bots.CoreBot.key, "k1");
    first.bots.CoreBot.key = "changed by the caller";
    first.bots.KitBot = { url: "https://x.example", key: "k" };
    assert.deepEqual(Object.keys(readNotifyConfig(deps).bots), ["CoreBot"]);
    assert.equal(readNotifyConfig(deps).bots.CoreBot.key, "k1");
    setBotNotifyConfig("CoreBot", { url: "https://hooks.example/1", key: "k2" }, deps);
    assert.equal(readNotifyConfig(deps).bots.CoreBot.key, "k2");
    writeFileSync(deps.configFile, "not json");
    assert.deepEqual(readNotifyConfig(deps).bots, {}, "damaged: read as empty");
    writeFileSync(deps.configFile, JSON.stringify({ bots: { KitBot: { url: "https://hooks.example/2", key: "k3" } }, userName: "Alex" }));
    assert.deepEqual([Object.keys(readNotifyConfig(deps).bots), readNotifyConfig(deps).userName], [["KitBot"], "Alex"]);
    rmSync(deps.configFile);
    assert.deepEqual(readNotifyConfig(deps).bots, {}, "removed");
  });

  it("parses watch/notify flags", () => {
    const p = parseArgv(["notify", "test", "--bot", "CoreBot", "--dry-run"]);
    assert.deepEqual(p.positional, ["notify", "test"]);
    assert.equal(p.flags["dry-run"], true);
    assert.equal(parseArgv(["watch", "--status"]).flags.status, true);
    assert.equal(parseArgv(["watch", "--stop"]).flags.stop, true);
  });
});
