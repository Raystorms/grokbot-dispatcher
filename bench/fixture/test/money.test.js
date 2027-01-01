import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatAmount, parseAmount, splitAmount } from "../src/money.js";

describe("money", () => {
  it("parses and formats amounts", () => {
    assert.equal(parseAmount("12.5"), 1250);
    assert.equal(parseAmount("-3"), -300);
    assert.equal(formatAmount(1205), "12.05");
    assert.throws(() => parseAmount("1.234"), /Not an amount/);
  });

  it("splits an even amount", () => {
    assert.deepEqual(splitAmount(900, 3), [300, 300, 300]);
    assert.throws(() => splitAmount(900, 0), /people/);
  });
});
