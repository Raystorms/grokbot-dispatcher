import { it } from "node:test";
import assert from "node:assert/strict";
import { load } from "../../lib/check-load.mjs";

const { createInventory } = await load("src/inventory.js");
const optional = async (file, name) => (await load(file).catch(() => ({})))[name] ?? (() => assert.fail(`${file} has no ${name}`));
const formatReceipt = await optional("src/receipt.js", "formatReceipt");
const lowStock = await optional("src/low-stock.js", "lowStock");
const importOrders = await optional("src/import-orders.js", "importOrders");

const lines = [{ sku: "MUG-1", name: "Mug, blue", quantity: 2, price: 1250 }, { sku: "TEA-3", name: "Green tea", quantity: 1, price: 899 }];

it("formats a receipt", () => {
  assert.equal(formatReceipt({ id: "A-1", lines }), "2 x Mug, blue: 25.00\n1 x Green tea: 8.99\nTotal: 33.99");
  assert.equal(formatReceipt({ id: "A-1", lines, discount: "WELCOME10" }), "2 x Mug, blue: 25.00\n1 x Green tea: 8.99\nDiscount WELCOME10: -3.40\nTotal: 30.59");
});

it("lists low stock, fewest first", () => {
  const inventory = createInventory({ "TEA-3": 2, "MUG-1": 2, "POT-2": 0, "CUP-9": 3, "JAR-4": 10 });
  assert.deepEqual(lowStock(inventory, 3), [{ sku: "POT-2", left: 0 }, { sku: "MUG-1", left: 2 }, { sku: "TEA-3", left: 2 }, { sku: "CUP-9", left: 3 }]);
});

it("imports good lines and reports bad ones by number", () => {
  const good = (id) => JSON.stringify({ id, lines });
  const text = [good("A-1"), "", "{nope", good("A-2"), good("A-1"), '{"id":7,"lines":[]}', '{"id":"A-9"}', "null", "[]", good("A-3"), ""].join("\r\n");
  const { orders, errors } = importOrders(text);
  assert.deepEqual(orders.map((order) => order.id), ["A-1", "A-2", "A-3"]);
  assert.deepEqual(errors.map((error) => error.line), [3, 5, 6, 7, 8, 9]);
  assert.ok(errors.every((error) => typeof error.message === "string" && error.message));
});
