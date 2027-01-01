/** "12.50" -> 1250. Throws on anything that isn't an amount with at most two decimals. */
export function parseAmount(text) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(text).trim());
  if (!match) throw new Error(`Not an amount: ${text}`);
  const cents = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  return match[1] ? -cents : cents;
}

/** 1250 -> "12.50". */
export function formatAmount(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** Split an amount between `people`, as a list of cents, one entry each. */
export function splitAmount(cents, people) {
  if (!Number.isInteger(people) || people < 1) throw new Error("people must be a whole number above 0");
  const share = Math.floor(cents / people);
  const extra = cents - share * people;
  return Array.from({ length: people }, (_, i) => (i < extra ? share + 1 : share));
}
