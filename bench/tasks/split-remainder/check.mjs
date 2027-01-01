import { it } from "node:test";
import assert from "node:assert/strict";
import { load } from "../../lib/check-load.mjs";

const { splitAmount } = await load("src/money.js");

it("gives the first people the extra cents", () => {
  assert.deepEqual(splitAmount(10000, 3), [3334, 3333, 3333]);
  assert.deepEqual(splitAmount(1001, 4), [251, 250, 250, 250]);
  assert.deepEqual(splitAmount(2, 3), [1, 1, 0]);
});

it("always adds up, and still splits evenly", () => {
  for (const [cents, people] of [[999, 7], [1, 5], [0, 2], [123457, 11]]) {
    assert.equal(splitAmount(cents, people).reduce((a, b) => a + b, 0), cents);
  }
  assert.deepEqual(splitAmount(900, 3), [300, 300, 300]);
});
