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
      const next = new Map(stock);
      for (const { sku, quantity } of lines) {
        const left = next.get(sku) ?? 0;
        if (left < quantity) throw new Error(`Not enough stock for ${sku}: ${left} left, ${quantity} wanted`);
        next.set(sku, left - quantity);
      }
      for (const [sku, left] of next) stock.set(sku, left);
    },

    levels: () => Object.fromEntries(stock),
  };
}
