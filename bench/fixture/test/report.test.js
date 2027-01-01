import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { toCsv } from "../src/csv.js";
import { salesReport } from "../src/report.js";

const order = (id, placedAt) => ({ id, customer: "Alex", placedAt, lines: [{ sku: "MUG-1", name: "Mug", quantity: 1, price: 1000 }] });

describe("reports", () => {
  it("counts the orders in the range", () => {
    const orders = [order("A-1", "2024-02-28T10:00:00Z"), order("A-2", "2024-03-10T10:00:00Z"), order("A-3", "2024-04-01T10:00:00Z")];
    assert.deepEqual(salesReport(orders, "2024-03-01", "2024-03-31"), { from: "2024-03-01", to: "2024-03-31", count: 1, total: 1000 });
  });

  it("writes CSV, quoting a comma", () => {
    assert.equal(toCsv([{ sku: "MUG-1", name: "Mug, blue" }], ["sku", "name"]), 'sku,name\nMUG-1,"Mug, blue"\n');
  });
});
