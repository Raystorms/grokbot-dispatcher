import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureBotToken } from "../lib/auth.js";
import { orchestrationHeaders } from "../lib/t3-client.js";
import {
  parseTokenFileText,
  pickTokenFromOutput,
  readBotTokenFile,
} from "../lib/token-file.js";

const TOKEN = `${"eyJzdWIiOiJzYXJpYSJ9".repeat(4)}.${"Zm9vYmFyLWJhel9xdXg".repeat(2)}`;
const LOG_LINE =
  "timestamp=2026-10-21T10:00:00.000Z level=INFO fiber=#12 message=\"Removed expired attachment uploads\" count=0";
const NOISY_OUTPUT = `${LOG_LINE}\n${TOKEN}\nINFO done\n`;

function fakeSpawn(stdout, calls = []) {
  return (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "icacls") return { status: 0 };
    return { status: 0, stdout, stderr: "" };
  };
}

describe("pickTokenFromOutput", () => {
  it("extracts the token from noisy issue output", () => {
    assert.equal(pickTokenFromOutput(NOISY_OUTPUT), TOKEN);
    assert.equal(pickTokenFromOutput(`${TOKEN}\r\n`), TOKEN);
  });

  it("fails clearly without echoing output when no token is present", () => {
    assert.throws(
      () => pickTokenFromOutput(`${LOG_LINE}\nINFO Server ready\n`),
      (err) => /no session token/.test(err.message) && !err.message.includes("Removed expired"),
    );
    assert.throws(() => pickTokenFromOutput(""), /no session token/);
  });

  it("refuses to guess between two different token-shaped lines", () => {
    const other = TOKEN.replace(/^e/, "f");
    assert.throws(() => pickTokenFromOutput(`${TOKEN}\n${other}\n`), /refusing to guess/);
  });
});

describe("token file validation", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-token-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("accepts a clean token file with trailing newline", () => {
    const p = path.join(dir, "ScribeBot.token");
    writeFileSync(p, `${TOKEN}\n`);
    assert.equal(readBotTokenFile("ScribeBot", p), TOKEN);
  });

  it("rejects a corrupted token file with a clear error that hides contents", () => {
    const p = path.join(dir, "ScribeBot.token");
    writeFileSync(p, `${LOG_LINE}\n${TOKEN}\n`);
    assert.throws(
      () => readBotTokenFile("ScribeBot", p),
      (err) =>
        err.message.includes('bot "ScribeBot"') &&
        err.message.includes("Delete it and run: grokbot-dispatcher auth --bot ScribeBot") &&
        !err.message.includes(TOKEN) &&
        !err.message.includes("Removed expired"),
    );
    assert.equal(parseTokenFileText(`${TOKEN} extra`), null);
    assert.equal(parseTokenFileText(""), null);
  });

  it("the corrupted content really is an invalid header value", () => {
    const bad = `${LOG_LINE}\n${TOKEN}`;
    assert.throws(() => new Headers(orchestrationHeaders(bad)));
    assert.doesNotThrow(() => new Headers(orchestrationHeaders(TOKEN)));
  });
});

describe("ensureBotToken", () => {
  let dir;
  let tokenPath;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gd-auth-"));
    tokenPath = path.join(dir, "bots", "ScribeBot.token");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("writes only the token when issue output is noisy", async () => {
    const result = await ensureBotToken("ScribeBot", {
      tokenPath,
      spawnSync: fakeSpawn(NOISY_OUTPUT),
    });
    assert.equal(result.created, true);
    assert.equal(readFileSync(tokenPath, "utf8"), `${TOKEN}\n`);
  });

  it("does not write a token file when issue output has no token", async () => {
    await assert.rejects(
      ensureBotToken("ScribeBot", { tokenPath, spawnSync: fakeSpawn(`${LOG_LINE}\n`) }),
      /no session token/,
    );
    assert.throws(() => readFileSync(tokenPath));
  });

  it("replaces a corrupted existing token instead of skipping", async () => {
    await ensureBotToken("ScribeBot", { tokenPath, spawnSync: fakeSpawn(TOKEN) });
    writeFileSync(tokenPath, `${LOG_LINE}\n${TOKEN}\n`);
    let fetched = false;
    const calls = [];
    const result = await ensureBotToken("ScribeBot", {
      tokenPath,
      spawnSync: fakeSpawn(NOISY_OUTPUT, calls),
      fetch: async () => {
        fetched = true;
        return { ok: true };
      },
      serverRuntime: { baseUrl: "http://127.0.0.1:1" },
    });
    assert.equal(fetched, false, "corrupted token must never be sent");
    assert.equal(result.created, true);
    assert.equal(result.replacedCorrupt, true);
    assert.ok(calls.some(([cmd]) => cmd === "npx"));
    assert.equal(readFileSync(tokenPath, "utf8"), `${TOKEN}\n`);
  });

  it("skips when the existing token is clean and verifies", async () => {
    await ensureBotToken("ScribeBot", { tokenPath, spawnSync: fakeSpawn(TOKEN) });
    const calls = [];
    const result = await ensureBotToken("ScribeBot", {
      tokenPath,
      spawnSync: fakeSpawn(TOKEN, calls),
      fetch: async () => ({ ok: true }),
      serverRuntime: { baseUrl: "http://127.0.0.1:1" },
    });
    assert.equal(result.skipped, true);
    assert.equal(calls.length, 0);
  });
});
