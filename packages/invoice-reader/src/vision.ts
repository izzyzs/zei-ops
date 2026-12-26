/**
 * VisionModelExtractor: reads an invoice with a Claude model, in the app's own
 * server (decided Dec 8 and Dec 14). The TypeScript counterpart of
 * services/invoice-extract/invoice_extract/vision.py, with the same prompt and
 * output format, so the accuracy measured there holds here (vision.test.ts
 * fails if the two drift apart).
 *
 * The key comes from ANTHROPIC_API_KEY in the environment, read by the SDK.
 */

import Anthropic from "@anthropic-ai/sdk";
import { fromMicros, isIsoDate, toMicros, type ExtractionSource, type Reading } from "@zei-ops/core";
import { ReadError, type Extractor, type Hints, type InvoiceDocument } from "./extractor";

export const PROMPT = `You are reading one supplier invoice for a retail store. It may be a poor scan.

Return every product line exactly as printed, in the order printed, page by page.
- vendor_item_id: the distributor's item code as printed (no spaces added or removed). null if none.
- barcode: a UPC/EAN printed on the line, digits only. null if none.
- description: the printed description; join a description that wraps onto a second row.
- quantity: units SHIPPED on this invoice (not ordered). 0 if the line shipped nothing.
- backordered: units printed as backordered, 0 if none, null if the invoice has no such column.
- pack_size: units per pack if the line is priced per pack, else 1.
- unit_cost: the printed unit price, with every printed decimal (for example "1.020").
- line_total: the printed extended amount for the line, two decimals.
- page: the page number (1-based) the line is printed on.
- confidence: 0 to 1, how sure you are that every field on this line is read correctly.

Rows that are not products (ETA notes, backorder notes, comments, page totals) are not lines.
Invoice-level amounts that belong to no single line (an off-invoice discount, a handling
charge) go in adjustments, with discounts negative. Freight goes in the header only.

Header: the distributor's name, invoice number, invoice date (YYYY-MM-DD), the printed
merchandise subtotal, freight, and invoice total. Use null for anything not printed.

Money is a string with a dot for decimals and no currency sign or thousands separator.
Check your reading: quantity x unit_cost should equal line_total, and the lines plus
adjustments should equal the subtotal. Where they don't, look at the digits again; if the
print is still ambiguous, keep what is printed and lower that line's confidence.
`;

const TEXT = { type: ["string", "null"] };
const COUNT = { type: ["integer", "null"] };

const object = (properties: Record<string, unknown>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

export const OUTPUT_SCHEMA = object({
  header: object({
    distributor: TEXT,
    invoice_number: TEXT,
    invoice_date: TEXT,
    subtotal: TEXT,
    freight: TEXT,
    invoice_total: TEXT,
  }),
  lines: {
    type: "array",
    items: object({
      vendor_item_id: TEXT,
      barcode: TEXT,
      description: TEXT,
      quantity: COUNT,
      backordered: COUNT,
      pack_size: COUNT,
      unit_cost: TEXT,
      line_total: TEXT,
      page: { type: "integer" },
      confidence: { type: "number" },
    }),
  },
  adjustments: {
    type: "array",
    items: object({
      description: TEXT,
      amount: TEXT,
      page: { type: "integer" },
      confidence: { type: "number" },
    }),
  },
});

/** Normalises a model's money text to the schema's form ("-12.50", 2 to 4 decimals). */
export function money(value: unknown, places?: number): string | null {
  if (value == null) return null;
  const text = String(value).replace(/[^0-9.-]/g, "");
  if (!/^-?(\d+(\.\d*)?|\.\d+)$/.test(text)) return null;
  const decimals = text.split(".")[1]?.length ?? 0;
  return fromMicros(toMicros(text), places ?? Math.min(Math.max(decimals, 2), 4));
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const count = (v: unknown, min = 0): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.max(Math.trunc(v), min) : null);
const confidence = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : 0);
/** The model gives no position on the page, only the page. */
const source = (page: unknown): ExtractionSource => ({ page: count(page, 1) ?? 1, bbox: [0, 0, 1, 1] });

/** Maps the model's JSON onto the ExtractionResult header, lines and adjustments. */
export function toReading(data: any): Reading {
  const h = data?.header ?? {};
  const date = text(h.invoice_date);
  return {
    header: {
      distributor: text(h.distributor),
      invoice_number: text(h.invoice_number),
      invoice_date: date && isIsoDate(date) ? date : null,
      subtotal: money(h.subtotal, 2),
      freight: money(h.freight, 2),
      invoice_total: money(h.invoice_total, 2),
    },
    lines: (data?.lines ?? []).map((l: any) => ({
      vendor_item_id: text(l.vendor_item_id),
      barcode: text(l.barcode),
      description: text(l.description),
      quantity: count(l.quantity),
      backordered: count(l.backordered),
      pack_size: count(l.pack_size, 1),
      unit_cost: money(l.unit_cost),
      line_total: money(l.line_total, 2),
      confidence: confidence(l.confidence),
      source: source(l.page),
    })),
    adjustments: (data?.adjustments ?? []).map((a: any) => ({
      description: text(a.description),
      amount: money(a.amount, 2),
      confidence: confidence(a.confidence),
      source: source(a.page),
    })),
  };
}

type ImageType = "image/png" | "image/jpeg";

/** What the file is, from its first bytes, so a wrong extension doesn't matter. Null when it can't be read. */
export function fileType(data: Uint8Array): "application/pdf" | ImageType | null {
  const starts = (...bytes: number[]) => bytes.every((b, i) => data[i] === b);
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  return null;
}

/** The API takes 32 MB a request, and a file grows by a third on the way. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** The API takes 10 MB an image, counted after that growth. */
export const MAX_IMAGE_BYTES = 7_500_000;
const TIME_LIMIT_MS = 6 * 60_000;

function content(document: InvoiceDocument): Anthropic.ContentBlockParam {
  if (!document.data.length) throw new ReadError("The file is empty.");
  if (document.data.length > MAX_FILE_BYTES) throw new ReadError("The file is over 20 MB. Scan it at a lower resolution or split it.");
  const type = fileType(document.data);
  if (!type) throw new ReadError("This isn't a PDF, PNG or JPEG file.");
  if (type !== "application/pdf" && document.data.length > MAX_IMAGE_BYTES) throw new ReadError("The image is over 7.5 MB. Save it as a PDF or at a lower resolution.");
  const { buffer, byteOffset, byteLength } = document.data;
  const data = Buffer.from(buffer, byteOffset, byteLength).toString("base64");
  return type === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: type, data } }
    : { type: "image", source: { type: "base64", media_type: type, data } };
}

/** An API failure in words the person at the screen can act on. */
function explain(e: unknown): ReadError {
  if (e instanceof ReadError) return e;
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError)
    return new ReadError("The AI reading key was refused. Check ANTHROPIC_API_KEY in the app's settings.");
  if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError)
    return new ReadError("The AI reader is busy. Try again in a minute.");
  if (e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError)
    return new ReadError("Reading took too long and was stopped. Try again, or split a long invoice.");
  if (e instanceof Anthropic.APIConnectionError) return new ReadError("Couldn't reach the AI reader. Try again.");
  if (e instanceof Anthropic.APIError) return new ReadError(`The AI reader refused this file: ${e.message}`);
  return new ReadError(`Reading failed: ${e instanceof Error ? e.message : String(e)}`);
}

export interface VisionOptions {
  model: string;
  effort?: "low" | "medium" | "high";
  /** USD per million tokens, from deployment config. */
  prices?: { input: number; output: number };
  /** Notes about one distributor's invoices, added to the prompt. */
  instructions?: string;
  maxTokens?: number;
  /** Tests only; otherwise made on first use. */
  client?: Pick<Anthropic, "messages">;
}

export class VisionModelExtractor implements Extractor {
  readonly name: string;
  readonly version = "1";
  private client?: Pick<Anthropic, "messages">;

  constructor(readonly options: VisionOptions) {
    this.name = `vision:${options.model}`;
    this.client = options.client;
  }

  async read(document: InvoiceDocument, hints: Hints): Promise<{ reading: Reading; costUsd: number }> {
    const { model, effort = "medium", prices, instructions, maxTokens = 32_000 } = this.options;
    const file = content(document);
    if (!this.client && !process.env.ANTHROPIC_API_KEY) throw new ReadError("AI reading has no key yet. Set ANTHROPIC_API_KEY in the app's settings.");
    this.client ??= new Anthropic();

    let prompt = PROMPT;
    if (hints.distributor) prompt += `\nThe distributor is expected to be ${hints.distributor}.\n`;
    if (instructions?.trim()) prompt += `\nNotes for this distributor's invoices:\n${instructions.trim()}\n`;

    let costUsd = 0;
    try {
      const message = await this.client.messages
        .stream(
          {
            model,
            max_tokens: maxTokens,
            messages: [{ role: "user", content: [file, { type: "text", text: prompt }] }],
            output_config: { format: { type: "json_schema", schema: OUTPUT_SCHEMA }, effort },
          },
          { signal: AbortSignal.timeout(TIME_LIMIT_MS) },
        )
        .finalMessage();
      const { input_tokens, output_tokens } = message.usage;
      costUsd = Number(((input_tokens * (prices?.input ?? 0) + output_tokens * (prices?.output ?? 0)) / 1e6).toFixed(5));
      if (message.stop_reason === "refusal") throw new ReadError("The AI reader declined to read this file.", costUsd);
      if (message.stop_reason === "max_tokens") throw new ReadError("The invoice is too long to read in one go. Split it into fewer pages.", costUsd);
      if (message.stop_reason !== "end_turn") throw new ReadError("The AI reader stopped before it finished. Try again.", costUsd);
      const answer = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).at(-1);
      let data: unknown;
      try {
        data = JSON.parse(answer ?? "");
      } catch {
        throw new ReadError("The AI reader's answer couldn't be understood. Try again.", costUsd);
      }
      return { reading: toReading(data), costUsd };
    } catch (e) {
      throw explain(e);
    }
  }
}
