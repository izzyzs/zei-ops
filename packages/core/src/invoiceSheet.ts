/**
 * The invoice sheet a person types or corrects by hand, when AI reading fails
 * or misreads a line (docs/architecture.md, function A step 1). Every field is
 * text as typed; `sheetToResult` turns it into the same ExtractionResult a
 * reader returns, so review, matching and saving don't know the difference.
 */

import { finalizeExtraction, isIsoDate, type ExtractionResult, type ExtractionSource } from "./extraction";
import type { InvoiceResult } from "./importPlan";
import { fromMicros, lineValue, sumMoney, toMicros } from "./money";

export interface SheetRow {
  code: string;
  barcode: string;
  description: string;
  quantity: string;
  packSize: string;
  price: string;
  /** Empty: quantity × price. */
  amount: string;
  /** For a line a reader read: its fields then, and how sure it was. An unchanged line keeps its doubt (O5). */
  asRead?: { fields: string; confidence: number };
}

export type SheetField = Exclude<keyof SheetRow, "asRead">;
const FIELDS: SheetField[] = ["code", "barcode", "description", "quantity", "packSize", "price", "amount"];
const fieldsOf = (r: SheetRow) => JSON.stringify(FIELDS.map((f) => r[f].trim()));

export interface InvoiceSheet {
  invoiceNumber: string;
  invoiceDate: string;
  subtotal: string;
  freight: string;
  /** Discounts and other charges for the whole invoice, added up; a discount is negative. */
  adjustments: string;
  total: string;
  rows: SheetRow[];
}

export const emptyRow = (): SheetRow => ({ code: "", barcode: "", description: "", quantity: "", packSize: "", price: "", amount: "" });

export const emptySheet = (): InvoiceSheet => ({
  invoiceNumber: "",
  invoiceDate: "",
  subtotal: "",
  freight: "",
  adjustments: "",
  total: "",
  rows: [emptyRow()],
});

/** The sheet for correcting a reading by hand. */
export function sheetFrom(invoice: InvoiceResult): InvoiceSheet {
  const h = invoice.header;
  return {
    invoiceNumber: h.invoice_number ?? "",
    invoiceDate: h.invoice_date ?? "",
    subtotal: h.subtotal ?? "",
    freight: h.freight ?? "",
    adjustments: invoice.adjustments.length ? sumMoney(invoice.adjustments.map((a) => a.amount ?? "0")) : "",
    total: h.invoice_total ?? "",
    rows: invoice.lines.map((l) => {
      const row: SheetRow = {
        code: l.vendor_item_id ?? "",
        barcode: l.barcode ?? "",
        description: l.description ?? "",
        quantity: l.quantity == null ? "" : String(l.quantity),
        packSize: l.pack_size && l.pack_size > 1 ? String(l.pack_size) : "",
        price: l.unit_cost ?? "",
        amount: l.line_total ?? "",
      };
      return { ...row, asRead: { fields: fieldsOf(row), confidence: l.confidence } };
    }),
  };
}

const HAND: ExtractionSource = { page: 1, bbox: [0, 0, 1, 1] };
const isBlank = (r: SheetRow) => FIELDS.every((f) => !r[f].trim());

/** An amount as typed ("$1,234.5") in the schema's form ("1234.50"), or null when it isn't one. */
function typedMoney(value: string, places?: number): string | null {
  const text = value.trim().replace(/[$,\s]/g, "");
  if (!/^-?(\d+(\.\d*)?|\.\d+)$/.test(text)) return null;
  const decimals = text.split(".")[1]?.length ?? 0;
  return fromMicros(toMicros(text), places ?? Math.min(Math.max(decimals, 2), 4));
}

/** The sheet as a result to review, or what has to be fixed first. */
export function sheetToResult(sheet: InvoiceSheet, distributorName: string): { result: ExtractionResult } | { problems: string[] } {
  const problems: string[] = [];
  const money = (value: string, where: string, places?: number): string | null => {
    if (!value.trim()) return null;
    const amount = typedMoney(value, places);
    if (amount == null) problems.push(`${where} isn't an amount: ${value.trim()}`);
    return amount;
  };
  const count = (value: string, where: string, min: number): number | null => {
    if (!value.trim()) return null;
    const text = value.trim().replace(/,/g, "");
    if (/^\d{1,9}$/.test(text) && Number(text) >= min) return Number(text);
    problems.push(`${where} isn't a whole number${min ? ` of ${min} or more` : ""}: ${value.trim()}`);
    return null;
  };

  const date = sheet.invoiceDate.trim();
  if (!isIsoDate(date)) problems.push("Enter the invoice date.");
  const subtotal = money(sheet.subtotal, "Subtotal", 2);
  const freight = money(sheet.freight, "Freight", 2);
  const total = money(sheet.total, "Invoice total", 2);
  const adjustment = money(sheet.adjustments, "Discounts and other charges", 2);
  if (freight?.startsWith("-")) problems.push("Freight can't be negative.");

  const lines = sheet.rows.flatMap((r, i) => {
    if (isBlank(r)) return [];
    const where = `Line ${i + 1}`;
    if (!r.code.trim() && !r.barcode.trim() && !r.description.trim()) problems.push(`${where} needs an item code, a barcode or a description.`);
    const quantity = count(r.quantity, `${where} quantity`, 0);
    if (!r.quantity.trim()) problems.push(`${where} needs a quantity (0 if it didn't ship).`);
    const price = money(r.price, `${where} price`);
    if (!r.price.trim()) problems.push(`${where} needs a price (0 if it was free).`);
    if (price?.startsWith("-")) problems.push(`${where} price can't be negative.`);
    const typed = money(r.amount, `${where} amount`, 2);
    return [
      {
        vendor_item_id: r.code.trim() || null,
        barcode: r.barcode.trim() || null,
        description: r.description.trim() || null,
        quantity,
        backordered: null,
        pack_size: count(r.packSize, `${where} pack size`, 1) ?? 1,
        unit_cost: price,
        line_total: typed ?? (quantity != null && price != null ? lineValue(quantity, price) : null),
        confidence: r.asRead?.fields === fieldsOf(r) ? r.asRead.confidence : 1,
        source: HAND,
      },
    ];
  });
  if (!lines.length) problems.push("Enter at least one line.");
  if (problems.length) return { problems };

  const result = finalizeExtraction(
    {
      header: {
        distributor: distributorName,
        invoice_number: sheet.invoiceNumber.trim() || null,
        invoice_date: date,
        subtotal,
        freight,
        invoice_total: total,
      },
      lines,
      adjustments:
        adjustment != null && toMicros(adjustment) !== 0n
          ? [{ description: "Discounts and other charges", amount: adjustment, confidence: 1, source: HAND }]
          : [],
    },
    { name: "hand", version: "1", cost_usd: 0 },
  );
  return result.errors.length ? { problems: result.errors } : { result };
}
