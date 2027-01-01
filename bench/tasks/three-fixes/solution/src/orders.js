import { readFileSync } from "node:fs";
import { applyDiscount } from "./discounts.js";

/** Cents for one order: its lines, less its discount code if it has one. */
export function orderTotal(order) {
  const subtotal = order.lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
  return order.discount ? applyDiscount(subtotal, order.discount) : subtotal;
}

/** The orders sorted by id, as a new list. */
export function sortOrders(orders) {
  return [...orders].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
}

export function loadOrders(file) {
  const orders = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(orders)) throw new Error("The orders file must hold a list");
  return orders;
}
