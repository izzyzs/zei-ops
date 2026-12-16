/** Exact decimal money math in millionths, so no float rounding reaches a cost. */

const SCALE = 1_000_000n;

export function toMicros(value: string): bigint {
  const m = value.trim().match(/^(-?)(\d*)(?:\.(\d*))?$/);
  if (!m) throw new Error(`Not a decimal amount: ${value}`);
  const [, sign, whole = "", frac = ""] = m;
  const micros = BigInt(whole || "0") * SCALE + BigInt((frac + "000000").slice(0, 6));
  return sign ? -micros : micros;
}

export function fromMicros(micros: bigint, decimals: number): string {
  const unit = 10n ** BigInt(6 - decimals);
  const negative = micros < 0n;
  let abs = negative ? -micros : micros;
  abs = (abs + unit / 2n) / unit; // round half up
  const s = abs.toString().padStart(decimals + 1, "0");
  const out = decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s;
  return negative && abs !== 0n ? `-${out}` : out;
}

/** price × factor, rounded to cents. The factor spreads freight and invoice discounts (landedCost). */
export function scalePrice(price: string, factor: string): string {
  return fromMicros((toMicros(price) * toMicros(factor)) / SCALE, 2);
}

/** quantity × price, rounded to cents. */
export function lineValue(quantity: number, price: string): string {
  return fromMicros(BigInt(quantity) * toMicros(price), 2);
}

export function sumMoney(values: string[]): string {
  return fromMicros(values.reduce((s, v) => s + toMicros(v), 0n), 2);
}
