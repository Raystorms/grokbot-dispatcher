import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { codedError } from "../lib/coded-error.js";

describe("codedError", () => {
  it("is a plain Error with the message and the code", () => {
    const err = codedError("Nothing was sent", "send-refused");
    assert.equal(Object.getPrototypeOf(err), Error.prototype);
    assert.equal(err.message, "Nothing was sent");
    assert.deepEqual(Object.keys(err), ["code"]);
    assert.equal(err.code, "send-refused");
  });

  it("adds the extra properties after the code, in order", () => {
    const err = codedError("Not merged", "merge-failed", { hint: "Run pr-status", details: { gate: null } });
    assert.deepEqual(Object.keys(err), ["code", "hint", "details"]);
    assert.deepEqual(err.details, { gate: null });
  });

  it("leaves the code off when there is none, but keeps the extras", () => {
    for (const none of [undefined, null, ""]) {
      const err = codedError("Bad input", none, { fix: "Pass --x" });
      assert.deepEqual(Object.keys(err), ["fix"]);
    }
    assert.deepEqual(Object.keys(codedError("Bad input")), []);
  });

  it("keeps an extra that is undefined, as an assignment would", () => {
    const err = codedError("Refused", "refused", { hint: undefined });
    assert.ok(Object.hasOwn(err, "hint"));
    assert.equal(err.hint, undefined);
  });
});
