import { pastInvoiceKey, type PastDelivery } from "@zei-ops/core";
import prisma from "./db.server";

/**
 * Keeps what an imported invoice says was delivered, for the go-live opening
 * step. Saving the same invoice again replaces its rows, so a re-import or a
 * corrected pick never counts units twice.
 */
export async function savePastDeliveries(shop: string, deliveries: PastDelivery[]): Promise<number> {
  const first = deliveries[0];
  if (!first) return 0;
  const invoice = { shop, distributor: first.distributorHandle, invoiceKey: pastInvoiceKey(first.invoiceNumber) };
  await prisma.$transaction([
    prisma.pastDelivery.deleteMany({ where: invoice }),
    prisma.pastDelivery.createMany({
      data: deliveries.map(({ itemId, invoiceNumber, invoiceDate, units, unitCost }) => ({ ...invoice, itemId, invoiceNumber, invoiceDate, units, unitCost })),
    }),
  ]);
  return deliveries.length;
}
