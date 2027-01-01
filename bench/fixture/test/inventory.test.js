import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createInventory } from "../src/inventory.js";

describe("inventory", () => {
  it("takes reserved units out of stock and adds restocked ones", () => {
    const inventory = createInventory({ "MUG-1": 5 });
    inventory.reserve([{ sku: "MUG-1", quantity: 2 }]);
    assert.equal(inventory.available("MUG-1"), 3);
    inventory.restock("MUG-1", 4);
    assert.equal(inventory.available("MUG-1"), 7);
  });

  it("refuses an order it can't fill", () => {
    assert.throws(() => createInventory().reserve([{ sku: "MUG-1", quantity: 1 }]), /Not enough stock/);
  });
});
