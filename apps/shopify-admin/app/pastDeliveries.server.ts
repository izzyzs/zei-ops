import { pastInvoiceKey, type PastDelivery } from "@zei-ops/core";
import prisma from "./db.server";

/** One invoice's rows: its distributor and number. */
export interface PastInvoice {
  distributorHandle: string;
  invoiceNumber: string;
}

const keyOf = (shop: string, i: PastInvoice) => ({ shop, distributor: i.distributorHandle, invoiceKey: pastInvoiceKey(i.invoiceNumber) });

/** How many products' deliveries are kept from this invoice already. */
export const countPastDeliveries = (shop: string, invoice: PastInvoice): Promise<number> => prisma.pastDelivery.count({ where: keyOf(shop, invoice) });

/**
 * Keeps what an imported invoice says was delivered, for the go-live opening
 * step. Saving the same invoice again replaces its rows, so a re-import or a
 * corrected pick never counts units twice. `addPart`: this file is another
 * part of an invoice already imported, so only its own products' rows are
 * replaced. `savedAs`: the number and distributor this same file was saved
 * under before they were corrected; those rows go.
 */
export async function savePastDeliveries(shop: string, invoice: PastInvoice, deliveries: PastDelivery[], options: { addPart?: boolean; savedAs?: PastInvoice | null } = {}): Promise<void> {
  const key = keyOf(shop, invoice);
  const { addPart, savedAs } = options;
  const old = savedAs ? keyOf(shop, savedAs) : null;
  const moved = old && (old.distributor !== key.distributor || old.invoiceKey !== key.invoiceKey) ? [prisma.pastDelivery.deleteMany({ where: old })] : [];
  await prisma.$transaction([
    ...moved,
    prisma.pastDelivery.deleteMany({ where: addPart ? { ...key, itemId: { in: deliveries.map((d) => d.itemId) } } : key }),
    prisma.pastDelivery.createMany({
      data: deliveries.map(({ itemId, invoiceNumber, invoiceDate, units, unitCost }) => ({ ...key, itemId, invoiceNumber, invoiceDate, units, unitCost })),
    }),
  ]);
}

export async function loadPastDeliveries(shop: string): Promise<PastDelivery[]> {
  const rows: (Omit<PastDelivery, "distributorHandle"> & { distributor: string })[] = await prisma.pastDelivery.findMany({ where: { shop } });
  return rows.map(({ distributor, invoiceNumber, invoiceDate, itemId, units, unitCost }) => ({ distributorHandle: distributor, invoiceNumber, invoiceDate, itemId, units, unitCost }));
}
