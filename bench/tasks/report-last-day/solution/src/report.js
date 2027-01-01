import { orderTotal } from "./orders.js";

/** Orders placed from one day to another, both as YYYY-MM-DD in UTC. */
export function ordersBetween(orders, from, to) {
  const start = Date.parse(from);
  const end = Date.parse(to) + 24 * 60 * 60 * 1000;
  return orders.filter((order) => {
    const placed = Date.parse(order.placedAt);
    return placed >= start && placed < end;
  });
}

/** How many orders a date range had and what they came to, in cents. */
export function salesReport(orders, from, to) {
  const inRange = ordersBetween(orders, from, to);
  return { from, to, count: inRange.length, total: inRange.reduce((sum, order) => sum + orderTotal(order), 0) };
}
