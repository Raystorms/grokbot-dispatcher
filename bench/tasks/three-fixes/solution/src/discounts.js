const CODES = {
  WELCOME10: { type: "percent", value: 10 },
  SPRING25: { type: "percent", value: 25 },
  TAKE5: { type: "amount", value: 500 },
};

/** The subtotal in cents after a discount code. Throws on a code we don't have. */
export function applyDiscount(subtotal, code) {
  const discount = CODES[String(code).toUpperCase()];
  if (!discount) throw new Error(`Unknown discount code: ${code}`);
  if (discount.type === "percent") return subtotal - Math.round((subtotal * discount.value) / 100);
  return Math.max(0, subtotal - discount.value);
}
