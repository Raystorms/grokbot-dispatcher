#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { toCsv } from "./csv.js";
import { formatAmount } from "./money.js";
import { loadOrders, orderTotal, sortOrders } from "./orders.js";
import { salesReport } from "./report.js";

const DATA = fileURLToPath(new URL("../data/orders.json", import.meta.url));

const COMMANDS = {
  list: (orders) => sortOrders(orders).map((order) => `${order.id}  ${order.customer}  ${formatAmount(orderTotal(order))}`).join("\n"),

  report(orders, [from, to]) {
    if (!from || !to) throw new Error("report needs a first and a last day, as YYYY-MM-DD");
    const { count, total } = salesReport(orders, from, to);
    return `${from} to ${to}: ${count} orders, ${formatAmount(total)}`;
  },

  export(orders) {
    const rows = orders.flatMap((order) => order.lines.map((line) => ({ order: order.id, ...line, price: formatAmount(line.price) })));
    return toCsv(rows, ["order", "sku", "name", "quantity", "price"]).trimEnd();
  },
};

const [name, ...args] = process.argv.slice(2);
const command = COMMANDS[name];
if (!command) {
  console.error(`Usage: shopkit <${Object.keys(COMMANDS).join("|")}>`);
  process.exitCode = 1;
} else {
  try {
    console.log(command(loadOrders(DATA), args));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
