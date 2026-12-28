import { randomUUID } from "node:crypto";
import { extract, loadReaders, MAX_FILE_BYTES, pickExtractor, type ReaderConfig } from "@zei-ops/invoice-reader";
import prisma from "./db.server";
import { readState, runRead, type ReadState, type ReadStore } from "./invoiceReads";

/**
 * AI invoice reading in the app server (decided Dec 8 and Dec 14). Which model
 * reads which distributor comes from the deployment's YAML file named by
 * ZEI_OPS_EXTRACT_CONFIG; the key from ANTHROPIC_API_KEY.
 */

/** Reads are kept this long, then deleted when a new one starts. */
const KEEP_DAYS = 30;

const store: ReadStore = {
  find: (shop, id) => prisma.invoiceRead.findFirst({ where: { id, shop } }),
  touch: async (id) => void (await prisma.invoiceRead.updateMany({ where: { id, status: "working" }, data: { updatedAt: new Date() } })),
  finish: async (id, result) => void (await prisma.invoiceRead.update({ where: { id }, data: { status: result.errors.length ? "failed" : "done", result: JSON.stringify(result) } })),
};

let readers: Promise<ReaderConfig> | undefined;

/** The deployment's readers, loaded once. A failed load is tried again next time. */
function configured(): Promise<ReaderConfig> {
  const path = process.env.ZEI_OPS_EXTRACT_CONFIG;
  if (!path) throw new Error("AI reading isn't set up here: ZEI_OPS_EXTRACT_CONFIG names no reader config. You can still enter the invoice by hand.");
  readers ??= loadReaders(path).catch((e) => {
    readers = undefined;
    throw e;
  });
  return readers;
}

/** Starts a read and returns its id at once. */
export async function startRead(shop: string, distributorName: string, file: File): Promise<string> {
  if (!file.size) throw new Error("The file is empty.");
  if (file.size > MAX_FILE_BYTES) throw new Error("The file is over 20 MB. Scan it at a lower resolution or split it.");
  const extractor = pickExtractor(await configured(), distributorName);
  const data = new Uint8Array(await file.arrayBuffer());
  await prisma.invoiceRead.deleteMany({ where: { shop, createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } } });
  const id = randomUUID();
  await prisma.invoiceRead.create({ data: { id, shop, distributor: distributorName, filename: file.name, status: "working" } });
  void runRead(store, id, () => extract(extractor, { data, filename: file.name }, { distributor: distributorName }));
  return id;
}

/** The distributor a read was started for. */
export const readFor = async (shop: string, id: string): Promise<string | null> => (await prisma.invoiceRead.findFirst({ where: { id, shop }, select: { distributor: true } }))?.distributor ?? null;

export const readProgress = (shop: string, id: string): Promise<ReadState> => readState(store, shop, id);
