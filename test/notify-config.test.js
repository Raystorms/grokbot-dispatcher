import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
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
  validateHeaderName,
  validateWebhookUrl,
} from "../lib/notify-config.js";
import { parseArgv } from "../lib/parse-args.js";

function tmpDeps() {
  const dir = mkdtempSync(path.join(tmpdir(), "t3bot-notifycfg-"));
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
    const raw = JSON.parse(readFileSync(deps.configFile, "utf8"));
    assert.deepEqual(Object.keys(raw.bots), ["CoreBot"]);
    assert.equal(readNotifyConfig(deps).bots.CoreBot.header, "X-Key");
    assert.equal(removeBotNotifyConfig("COREBOT", deps), true);
    assert.deepEqual(readNotifyConfig(deps).bots, {});
    assert.deepEqual(describeBotConfig("x", null), { bot: "x", configured: false });
  });

  it("parses watch/notify flags", () => {
    const p = parseArgv(["notify", "test", "--bot", "CoreBot", "--dry-run"]);
    assert.deepEqual(p.positional, ["notify", "test"]);
    assert.equal(p.flags["dry-run"], true);
    assert.equal(parseArgv(["watch", "--status"]).flags.status, true);
    assert.equal(parseArgv(["watch", "--stop"]).flags.stop, true);
  });
});
