export function importOrders(text) {
  const orders = [];
  const errors = [];
  const seen = new Set();
  text.split(/\r?\n/).forEach((raw, index) => {
    if (!raw.trim()) return;
    const refuse = (message) => errors.push({ line: index + 1, message });
    let order;
    try {
      order = JSON.parse(raw);
    } catch {
      return refuse("Not valid JSON");
    }
    if (typeof order?.id !== "string" || !Array.isArray(order.lines)) return refuse("Not an order with an id and lines");
    if (seen.has(order.id)) return refuse(`Repeated id ${order.id}`);
    seen.add(order.id);
    orders.push(order);
  });
  return { orders, errors };
}
