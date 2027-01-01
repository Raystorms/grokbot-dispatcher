/** Stock levels by SKU, e.g. `createInventory({ "MUG-1": 12 })`. */
export function createInventory(levels = {}) {
  const stock = new Map(Object.entries(levels));

  return {
    available: (sku) => stock.get(sku) ?? 0,

    /** Add units of a SKU. */
    restock(sku, quantity) {
      stock.set(sku, (stock.get(sku) ?? 0) + quantity);
    },

    /** Take every line of an order out of stock. */
    reserve(lines) {
      for (const { sku, quantity } of lines) {
        const left = stock.get(sku) ?? 0;
        if (left < quantity) throw new Error(`Not enough stock for ${sku}: ${left} left, ${quantity} wanted`);
        stock.set(sku, left - quantity);
      }
    },

    levels: () => Object.fromEntries(stock),
  };
}
