/**
 * Unit cost rule (docs/decisions.md): what is actually paid per unit, with
 * invoice-level freight and adjustments (an off-invoice discount is negative)
 * spread across lines in proportion to their value.
 *
 * Spreading by value is the same as scaling every unit price by
 * (lines total + extras) / lines total, so backordered lines (no amount on
 * this invoice) get the same treatment as shipped ones.
 *
 * Free lines (price 0) stay 0 and are reported, because how free goods count
 * is still an open decision.
 */

export interface CostLine {
  unitPrice: string; // as printed, e.g. "1.02"
  lineTotal: string | null; // amount charged on this invoice
}

export interface LandedCosts {
  factor: string; // the scale applied to every printed price, 6 decimals
  unitCosts: (string | null)[]; // per line, 2 decimals; null when the line can't be costed
  freeLines: number[]; // indexes of lines with a printed price of 0
}

const SCALE = 1_000_000n;

function toMicros(value: string): bigint {
  const m = value.trim().match(/^(-?)(\d*)(?:\.(\d*))?$/);
  if (!m) throw new Error(`Not a decimal amount: ${value}`);
  const [, sign, whole = "", frac = ""] = m;
  const micros = BigInt(whole || "0") * SCALE + BigInt((frac + "000000").slice(0, 6));
  return sign ? -micros : micros;
}

function fromMicros(micros: bigint, decimals: number): string {
  const unit = 10n ** BigInt(6 - decimals);
  const negative = micros < 0n;
  let abs = negative ? -micros : micros;
  abs = (abs + unit / 2n) / unit; // round half up
  const s = abs.toString().padStart(decimals + 1, "0");
  const out = decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s;
  return negative && abs !== 0n ? `-${out}` : out;
}

export function landedUnitCosts(lines: CostLine[], freight: string | null, adjustments: string[]): LandedCosts {
  const linesTotal = lines.reduce((sum, l) => sum + (l.lineTotal ? toMicros(l.lineTotal) : 0n), 0n);
  const extras = (freight ? toMicros(freight) : 0n) + adjustments.reduce((s, a) => s + toMicros(a), 0n);
  if (linesTotal <= 0n) {
    return { factor: "1.000000", unitCosts: lines.map((l) => (toMicros(l.unitPrice) > 0n ? fromMicros(toMicros(l.unitPrice), 2) : null)), freeLines: lines.flatMap((l, i) => (toMicros(l.unitPrice) === 0n ? [i] : [])) };
  }
  const factorMicros = ((linesTotal + extras) * SCALE) / linesTotal;
  const freeLines: number[] = [];
  const unitCosts = lines.map((l, i) => {
    const price = toMicros(l.unitPrice);
    if (price === 0n) {
      freeLines.push(i);
      return null;
    }
    return fromMicros((price * factorMicros) / SCALE, 2);
  });
  return { factor: fromMicros(factorMicros, 6), unitCosts, freeLines };
}
