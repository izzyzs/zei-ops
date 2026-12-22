/**
 * The ExtractionResult every invoice reader returns, and the code all readers
 * share (docs/architecture.md, Extractor interface): the total check (E3) and
 * the shape check (E1). The format itself is defined once, in
 * services/invoice-extract/schema/; `extraction.test.ts` holds this file's
 * shape check to that schema, and its total check to the Python service's.
 */

import { fromMicros, toMicros } from "./money";

export interface ExtractionSource {
  page: number;
  /** x0, y0, x1, y1 as fractions of the page, top left origin. */
  bbox: [number, number, number, number];
}

export interface ExtractionHeader {
  distributor: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  subtotal: string | null;
  freight: string | null;
  invoice_total: string | null;
}

export interface ExtractionLine {
  vendor_item_id: string | null;
  barcode: string | null;
  description: string | null;
  quantity: number | null;
  backordered: number | null;
  pack_size: number | null;
  unit_cost: string | null;
  line_total: string | null;
  confidence: number;
  source: ExtractionSource;
}

export interface ExtractionAdjustment {
  description: string | null;
  amount: string | null;
  confidence: number;
  source: ExtractionSource;
}

export interface ExtractionChecks {
  lines_total: string | null;
  adjustments_total: string | null;
  expected_lines_total: string | null;
  total_matches: boolean | null;
  difference: string | null;
  lines_missing_ids: number[];
  low_confidence_lines: number[];
}

export interface ExtractorInfo {
  name: string;
  version: string;
  cost_usd: number;
}

export interface Reading {
  header: ExtractionHeader;
  lines: ExtractionLine[];
  adjustments: ExtractionAdjustment[];
}

export interface ExtractionResult extends Reading {
  schema_version: "1";
  checks: ExtractionChecks;
  extractor: ExtractorInfo;
  errors: string[];
}

const LOW_CONFIDENCE = 0.8;
const CENT = 10_000n; // in millionths

export const emptyHeader = (): ExtractionHeader => ({
  distributor: null,
  invoice_number: null,
  invoice_date: null,
  subtotal: null,
  freight: null,
  invoice_total: null,
});

/**
 * E3: the same check for every reader. The lines plus any invoice-level
 * adjustments are compared with the printed subtotal, or with the total minus
 * freight when no subtotal is printed.
 */
export function computeChecks(header: ExtractionHeader, lines: ExtractionLine[], adjustments: ExtractionAdjustment[]): ExtractionChecks {
  const sum = (values: (string | null)[]) => values.reduce((s, v) => s + (v == null ? 0n : toMicros(v)), 0n);
  const totals = lines.map((l) => l.line_total);
  const amounts = adjustments.map((a) => a.amount);
  const linesTotal = lines.length ? sum(totals) : null;
  const adjustmentsTotal = sum(amounts);

  let expected = header.subtotal == null ? null : toMicros(header.subtotal);
  if (expected == null && header.invoice_total != null) expected = toMicros(header.invoice_total) - toMicros(header.freight ?? "0");

  const difference = linesTotal == null || expected == null ? null : linesTotal + adjustmentsTotal - expected;
  const everyAmountRead = [...totals, ...amounts].every((v) => v != null);
  const cents = (v: bigint | null) => (v == null ? null : fromMicros(v, 2));
  return {
    lines_total: cents(linesTotal),
    adjustments_total: cents(adjustmentsTotal),
    expected_lines_total: cents(expected),
    total_matches: difference == null ? null : difference <= CENT && difference >= -CENT && everyAmountRead,
    difference: cents(difference),
    lines_missing_ids: lines.flatMap((l, i) => (!l.barcode && !l.vendor_item_id ? [i] : [])),
    low_confidence_lines: lines.flatMap((l, i) => (l.confidence < LOW_CONFIDENCE ? [i] : [])),
  };
}

const MONEY = /^-?[0-9]+\.[0-9]{2,4}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date written YYYY-MM-DD. */
export function isIsoDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** What is wrong with a reading's shape, checked before it is trusted. Empty when it fits the schema. */
export function readingProblems(reading: Reading): string[] {
  const problems: string[] = [];
  const check = (ok: boolean, where: string, what: string) => {
    if (!ok) problems.push(`${where} ${what}`);
  };
  const text = (v: unknown, where: string) => check(v === null || typeof v === "string", where, "isn't text");
  const money = (v: unknown, where: string) => check(v === null || (typeof v === "string" && MONEY.test(v)), where, "isn't an amount");
  const count = (v: unknown, where: string, min: number) =>
    check(v === null || (Number.isInteger(v) && (v as number) >= min), where, "isn't a whole number");
  const fraction = (v: unknown) => typeof v === "number" && v >= 0 && v <= 1;
  const read = (v: { confidence: number; source: ExtractionSource }, where: string) => {
    check(fraction(v.confidence), `${where} confidence`, "isn't between 0 and 1");
    const s = v.source;
    check(!!s && Number.isInteger(s.page) && s.page >= 1, `${where} page`, "isn't a page number");
    check(!!s && Array.isArray(s.bbox) && s.bbox.length === 4 && s.bbox.every(fraction), `${where} position`, "isn't on the page");
  };

  const h = reading.header;
  text(h.distributor, "distributor");
  text(h.invoice_number, "invoice number");
  check(h.invoice_date === null || (typeof h.invoice_date === "string" && isIsoDate(h.invoice_date)), "invoice date", "isn't a date");
  money(h.subtotal, "subtotal");
  money(h.freight, "freight");
  money(h.invoice_total, "invoice total");
  reading.lines.forEach((l, i) => {
    const where = `line ${i + 1}`;
    text(l.vendor_item_id, `${where} item code`);
    text(l.barcode, `${where} barcode`);
    text(l.description, `${where} description`);
    count(l.quantity, `${where} quantity`, 0);
    count(l.backordered, `${where} backordered`, 0);
    count(l.pack_size, `${where} pack size`, 1);
    money(l.unit_cost, `${where} price`);
    money(l.line_total, `${where} amount`);
    read(l, where);
  });
  reading.adjustments.forEach((a, i) => {
    const where = `adjustment ${i + 1}`;
    text(a.description, `${where} description`);
    money(a.amount, where);
    read(a, where);
  });
  return problems;
}

/**
 * The full result for one reading (E1–E3). A reading that doesn't fit the
 * schema becomes an empty result with an error, never a different shape.
 */
export function finalizeExtraction(reading: Reading, extractor: ExtractorInfo, errors: string[] = []): ExtractionResult {
  const problems = readingProblems(reading);
  const { header, lines, adjustments } = problems.length ? { header: emptyHeader(), lines: [], adjustments: [] } : reading;
  return {
    schema_version: "1",
    header,
    lines,
    adjustments,
    checks: computeChecks(header, lines, adjustments),
    extractor,
    errors: problems.length ? [...errors, `The reading came back in the wrong shape: ${problems[0]}.`] : errors,
  };
}
