/**
 * Unit cost rule (docs/decisions.md): what is actually paid per unit, with
 * invoice-level freight and adjustments (an off-invoice discount is negative)
 * spread across lines in proportion to their value.
 *
 * Spreading by value is the same as scaling every unit price by
 * (lines total + extras) / lines total, so backordered lines (no amount on
 * this invoice) get the same treatment as shipped ones.
 *
 * Free lines (price 0) stay 0 and are reported. An import never writes a $0
 * cost to an offer; free goods are received at $0 (decided Dec 18) and never
 * change an offer.
 */

import { fromMicros, toMicros } from "./money";

export interface CostLine {
  unitPrice: string; // as printed, e.g. "1.02"
  lineTotal: string | null; // amount charged on this invoice
  packSize?: number | null; // units the printed price buys; the unit cost is per single unit (O6)
}

export interface LandedCosts {
  factor: string; // the scale applied to every printed price, 6 decimals
  unitCosts: (string | null)[]; // per line, 2 decimals; null when the line can't be costed
  freeLines: number[]; // indexes of lines with a printed price of 0
}

const SCALE = 1_000_000n;

const pack = (l: CostLine): bigint => BigInt(l.packSize && l.packSize > 1 ? l.packSize : 1);

export function landedUnitCosts(lines: CostLine[], freight: string | null, adjustments: string[]): LandedCosts {
  const linesTotal = lines.reduce((sum, l) => sum + (l.lineTotal ? toMicros(l.lineTotal) : 0n), 0n);
  const extras = (freight ? toMicros(freight) : 0n) + adjustments.reduce((s, a) => s + toMicros(a), 0n);
  if (linesTotal <= 0n) {
    return { factor: "1.000000", unitCosts: lines.map((l) => (toMicros(l.unitPrice) > 0n ? fromMicros(toMicros(l.unitPrice) / pack(l), 2) : null)), freeLines: lines.flatMap((l, i) => (toMicros(l.unitPrice) === 0n ? [i] : [])) };
  }
  const factorMicros = ((linesTotal + extras) * SCALE) / linesTotal;
  const freeLines: number[] = [];
  const unitCosts = lines.map((l, i) => {
    const price = toMicros(l.unitPrice);
    if (price === 0n) {
      freeLines.push(i);
      return null;
    }
    return fromMicros((price * factorMicros) / (SCALE * pack(l)), 2);
  });
  return { factor: fromMicros(factorMicros, 6), unitCosts, freeLines };
}
