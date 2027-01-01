export function lowStock(inventory, threshold) {
  return Object.entries(inventory.levels())
    .map(([sku, left]) => ({ sku, left }))
    .filter(({ left }) => left <= threshold)
    .sort((a, b) => a.left - b.left || a.sku.localeCompare(b.sku));
}
