import { formatAmount } from "./money.js";
import { orderTotal } from "./orders.js";

export function formatReceipt(order) {
  const total = orderTotal(order);
  const subtotal = orderTotal({ ...order, discount: undefined });
  return [
    ...order.lines.map((line) => `${line.quantity} x ${line.name}: ${formatAmount(line.price * line.quantity)}`),
    ...(order.discount ? [`Discount ${order.discount}: -${formatAmount(subtotal - total)}`] : []),
    `Total: ${formatAmount(total)}`,
  ].join("\n");
}
