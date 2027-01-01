import { it } from "node:test";
import assert from "node:assert/strict";
import { load } from "../../lib/check-load.mjs";

const { salesReport } = await load("src/report.js");
const order = (placedAt) => ({ id: "A-1", placedAt, lines: [{ quantity: 1, price: 1000 }] });
const count = (...times) => salesReport(times.map(order), "2024-03-01", "2024-03-31").count;

it("counts the whole last day", () => {
  assert.equal(count("2024-03-31T15:00:00Z"), 1);
  assert.equal(count("2024-03-31T23:59:59.999Z"), 1);
  assert.equal(count("2024-03-31T00:00:00Z"), 1);
});

it("counts from the start of the first day and stops at the next day", () => {
  assert.equal(count("2024-03-01T00:00:00Z"), 1);
  assert.equal(count("2024-02-29T23:59:59.999Z", "2024-04-01T00:00:00Z"), 0);
});

it("works for a range of one day", () => {
  assert.equal(salesReport([order("2024-03-10T12:00:00Z")], "2024-03-10", "2024-03-10").count, 1);
});
