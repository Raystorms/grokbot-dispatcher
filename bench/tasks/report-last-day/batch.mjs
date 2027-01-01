import assert from "node:assert/strict";
import { load } from "../../lib/check-load.mjs";

// Two independent monthly rollups, large enough to keep each worker busy without a large fixture on disk.
const { salesReport } = await load("src/report.js");
const month = process.argv[2];
const day = `2024-${month}-31`;
const orders = Array.from({ length: 10_000 }, (_, i) => ({
  id: `A-${i}`, placedAt: `${day}T15:00:00Z`, lines: [{ quantity: 1, price: i }],
}));
for (let i = 0; i < 500; i++) {
  const report = salesReport(orders, `2024-${month}-01`, day);
  assert.equal(report.count, orders.length);
  assert.equal(report.total, 49_995_000);
}
