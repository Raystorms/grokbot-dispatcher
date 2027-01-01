import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orderTotal, sortOrders } from "../src/orders.js";

const order = (id, price, extra = {}) => ({ id, customer: "Alex", placedAt: "2024-03-05T10:00:00Z", lines: [{ sku: "MUG-1", name: "Mug", quantity: 2, price }], ...extra });

describe("orders", () => {
  it("totals the lines, less the discount", () => {
    assert.equal(orderTotal(order("A-1", 1000)), 2000);
    assert.equal(orderTotal(order("A-1", 1000, { discount: "welcome10" })), 1800);
    assert.equal(orderTotal(order("A-1", 1000, { discount: "TAKE5" })), 1500);
    assert.throws(() => orderTotal(order("A-1", 1000, { discount: "NOPE" })), /Unknown discount/);
  });

  it("sorts by id without changing the list", () => {
    const orders = [order("A-2", 1), order("A-1", 1)];
    assert.deepEqual(sortOrders(orders).map((o) => o.id), ["A-1", "A-2"]);
    assert.equal(orders[0].id, "A-2");
  });
});
