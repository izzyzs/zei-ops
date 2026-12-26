/**
 * The Extractor contract in TypeScript, the counterpart of
 * services/invoice-extract/invoice_extract/base.py. An implementation returns
 * only what it read; `extract` adds the shared checks (E3), names the reader
 * and its cost (E2), and turns any failure into an empty result with an error
 * (E1), so callers always get an ExtractionResult.
 */

import { emptyHeader, finalizeExtraction, type ExtractionResult, type Reading } from "@zei-ops/core";

export interface InvoiceDocument {
  data: Uint8Array;
  filename: string;
}

export interface Hints {
  /** The distributor the person picked, by name. */
  distributor?: string;
}

/** A failure whose message is written for the person at the screen. Carries what the attempt cost. */
export class ReadError extends Error {
  constructor(
    message: string,
    readonly costUsd = 0,
  ) {
    super(message);
    this.name = "ReadError";
  }
}

export interface Extractor {
  readonly name: string;
  readonly version: string;
  /** Reads the document, or throws. Use `extract`, which never throws. */
  read(document: InvoiceDocument, hints: Hints): Promise<{ reading: Reading; costUsd: number }>;
}

export async function extract(extractor: Extractor, document: InvoiceDocument, hints: Hints = {}): Promise<ExtractionResult> {
  const info = (cost_usd: number) => ({ name: extractor.name, version: extractor.version, cost_usd });
  try {
    const { reading, costUsd } = await extractor.read(document, hints);
    const header = { ...reading.header, distributor: reading.header.distributor || hints.distributor || null };
    return finalizeExtraction({ ...reading, header }, info(costUsd));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const header = { ...emptyHeader(), distributor: hints.distributor || null };
    return finalizeExtraction({ header, lines: [], adjustments: [] }, info(e instanceof ReadError ? e.costUsd : 0), [message]);
  }
}
