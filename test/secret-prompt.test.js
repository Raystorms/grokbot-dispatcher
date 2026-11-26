import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import { readUrlAndKey } from "../lib/cli/secret-prompt.js";

/** A console stdin: isTTY set, lines written once readline is listening. */
function ttyInput(lines) {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  let i = 0;
  const feed = () => setImmediate(() => i < lines.length && input.write(`${lines[i++]}\r`));
  return { input, feed };
}

describe("readUrlAndKey", () => {
  it("takes the URL then the key from piped stdin, trimmed, blank lines dropped", async () => {
    const stdin = Readable.from(["  https://example.com/hook \r\n", "\n", "Bearer abc\n"]);
    assert.deepEqual(await readUrlAndKey({ stdin }), { url: "https://example.com/hook", key: "Bearer abc" });
  });

  it("gives empty strings for lines piped stdin leaves out", async () => {
    assert.deepEqual(await readUrlAndKey({ stdin: Readable.from([""]) }), { url: "", key: "" });
  });

  it("asks on stderr at a console, with the connector's secret prompt, and never echoes the key", async () => {
    const { input, feed } = ttyInput(["https://example.com/hook", "s3cret"]);
    const stderr = new PassThrough();
    let shown = "";
    stderr.on("data", (d) => {
      shown += d;
      feed();
    });
    const result = await readUrlAndKey({ stdin: input, stderr, secretPrompt: "Signing secret (hidden): " });
    assert.deepEqual(result, { url: "https://example.com/hook", key: "s3cret" });
    assert.match(shown, /Webhook URL: /);
    assert.match(shown, /Signing secret \(hidden\): /);
    assert.ok(!shown.includes("s3cret"), "the key is masked");
  });
});
