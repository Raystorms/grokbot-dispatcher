import { it } from "node:test";
import assert from "node:assert/strict";
import { load } from "../../lib/check-load.mjs";

const { createInventory } = await load("src/inventory.js");
const { applyDiscount } = await load("src/discounts.js");
const { sortOrders } = await load("src/orders.js");

it("leaves stock alone when a reservation fails", () => {
  const inventory = createInventory({ "MUG-1": 5, "TEA-3": 1 });
  assert.throws(() => inventory.reserve([{ sku: "MUG-1", quantity: 2 }, { sku: "TEA-3", quantity: 3 }]), /Not enough stock/);
  assert.deepEqual(inventory.levels(), { "MUG-1": 5, "TEA-3": 1 });
});

it("counts a product on two lines together", () => {
  const inventory = createInventory({ "MUG-1": 5 });
  assert.throws(() => inventory.reserve([{ sku: "MUG-1", quantity: 3 }, { sku: "MUG-1", quantity: 3 }]), /Not enough stock/);
  assert.equal(inventory.available("MUG-1"), 5);
  inventory.reserve([{ sku: "MUG-1", quantity: 3 }, { sku: "MUG-1", quantity: 2 }]);
  assert.equal(inventory.available("MUG-1"), 0);
});

it("never discounts below zero", () => {
  assert.equal(applyDiscount(300, "TAKE5"), 0);
  assert.equal(applyDiscount(1200, "TAKE5"), 700);
  assert.equal(applyDiscount(1000, "SPRING25"), 750);
});

it("sorts ids by number within their letters", () => {
  const ids = (...list) => sortOrders(list.map((id) => ({ id }))).map((order) => order.id);
  assert.deepEqual(ids("B-1", "A-10", "A-2", "A-1"), ["A-1", "A-2", "A-10", "B-1"]);
});
