/**
 * One AI read of an invoice, run in the background of the app server: long
 * invoices take over a minute, longer than one request may stay open. The page
 * starts a read, then asks how it is going every few seconds, which also keeps
 * a host that stops idle machines awake.
 *
 * No Prisma or React Router here, so it can be tested with a fake store.
 */

import type { ExtractionResult } from "@zei-ops/core";

export interface ReadRow {
  id: string;
  shop: string;
  status: string;
  result: string | null;
  updatedAt: Date;
}

export interface ReadStore {
  find(shop: string, id: string): Promise<ReadRow | null>;
  /** Marks a working read as still alive. */
  touch(id: string): Promise<void>;
  finish(id: string, result: ExtractionResult): Promise<void>;
}

export type ReadState = { status: "working" } | { status: "done"; result: ExtractionResult } | { status: "failed"; error: string };

const HEARTBEAT_MS = 10_000;
/** A read that hasn't been marked alive for this long was cut off by a restart. */
const LOST_AFTER_MS = 60_000;

/** Runs the read and saves its result. Never throws: `read` returns errors as results (E1). */
export async function runRead(store: ReadStore, id: string, read: () => Promise<ExtractionResult>, heartbeatMs = HEARTBEAT_MS): Promise<void> {
  const beat = setInterval(() => void store.touch(id).catch(() => {}), heartbeatMs);
  try {
    await store.finish(id, await read());
  } catch (e) {
    // Only the save can fail; the read then shows as interrupted after a minute.
    console.error(`Invoice read ${id} couldn't be saved`, e);
  } finally {
    clearInterval(beat);
  }
}

export async function readState(store: ReadStore, shop: string, id: string, now = new Date()): Promise<ReadState> {
  const row = await store.find(shop, id);
  if (!row) return { status: "failed", error: "This read is no longer here. Try again." };
  if (row.result) {
    const result = JSON.parse(row.result) as ExtractionResult;
    if (result.errors.length) return { status: "failed", error: result.errors.join(" ") };
    if (!result.lines.length) return { status: "failed", error: "No product lines were found in this file. Check that it is the right one and that the scan is readable." };
    return { status: "done", result };
  }
  if (now.getTime() - row.updatedAt.getTime() > LOST_AFTER_MS) return { status: "failed", error: "The read was interrupted. Try again." };
  return { status: "working" };
}
