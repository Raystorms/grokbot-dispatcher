import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cutText, oneLine, RESULT_TEXT_MAX, RESULT_TEXT_MAX_BYTES } from "../lib/text.js";

describe("text: cutText", () => {
  it("empty input is an empty uncut text: '', null and undefined", () => {
    assert.deepEqual(cutText(""), { text: "", truncated: false });
    assert.deepEqual(cutText(null), { text: "", truncated: false });
    assert.deepEqual(cutText(undefined), { text: "", truncated: false });
  });

  it("a number is its string: NaN is 'NaN', -0 is '0'", () => {
    assert.deepEqual(cutText(NaN), { text: "NaN", truncated: false });
    assert.deepEqual(cutText(-0), { text: "0", truncated: false });
  });

  it("cuts at the character cap: a text of exactly the cap is whole, one past it is cut, a cap of 0 leaves nothing", () => {
    assert.deepEqual(cutText("abc", 3), { text: "abc", truncated: false });
    assert.deepEqual(cutText("abc", 2), { text: "ab", truncated: true });
    assert.deepEqual(cutText("abc", 0), { text: "", truncated: true });
  });

  it("a cap that falls inside a surrogate pair drops the half pair", () => {
    assert.deepEqual(cutText("a😀", 2), { text: "a", truncated: true });
    assert.deepEqual(cutText("a😀", 3), { text: "a😀", truncated: false });
  });

  it("measures bytes as serialized: a control character is 6 bytes, so the cap counts them", () => {
    const three = String.fromCharCode(1).repeat(3);
    assert.deepEqual(cutText(three, 10, 18), { text: three, truncated: false });
    assert.deepEqual(cutText(three, 10, 12), { text: three.slice(0, 2), truncated: true });
    assert.deepEqual(cutText(three, 10, 6), { text: three.slice(0, 1), truncated: true });
  });

  it("defaults to the wake result's caps", () => {
    assert.equal(RESULT_TEXT_MAX, 32_000);
    assert.equal(RESULT_TEXT_MAX_BYTES, 96_000);
    assert.deepEqual(cutText("x".repeat(RESULT_TEXT_MAX)).truncated, false);
    const cut = cutText("x".repeat(RESULT_TEXT_MAX + 1));
    assert.equal(cut.truncated, true);
    assert.equal(cut.text.length, RESULT_TEXT_MAX);
  });
});

describe("text: oneLine", () => {
  it("collapses whitespace, trims, and ends a cut text with an ellipsis", () => {
    assert.equal(oneLine("  a \n\t b  ", 10), "a b");
    assert.equal(oneLine("abcdef", 4), "abc…");
    assert.equal(oneLine(null, 4), "");
  });
});
