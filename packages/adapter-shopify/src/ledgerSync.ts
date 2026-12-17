/**
 * The cost ledger's reads from Shopify (build step 5a): orders and refunds
 * updated since the bookmark, turned into ledger events, and on-hand counts
 * for the nightly check. Its one write: Shopify's "Cost per item" (L6).
 * Nothing here changes inventory (L2).
 */

import { fromMicros, toMicros, type CostWriter, type LedgerEvent } from "@zei-ops/core";
import { variantGid } from "./offers";
import type { AdminGraphql } from "./setup/runSetup";

const numericId = (gid: string) => gid.slice(gid.lastIndexOf("/") + 1);
const errors = (list: { message: string }[]) => list.map((e) => e.message).join("; ");

export interface ShopifyOrder {
  id: string;
  updatedAt: string;
  lineItems: {
    id: string;
    quantity: number;
    itemId: string | null; // null: a custom item with no variant
    tracked: boolean;
    /** After every discount allocated to the line, before tax. */
    netTotal: string;
  }[];
  fulfillments: { id: string; status: string; createdAt: string; locationId: string | null; lines: { id: string; quantity: number; lineItemId: string }[] }[];
  refunds: { id: string; createdAt: string; lines: { id: string | null; quantity: number; restockType: string; restocked: boolean; subtotal: string; lineItemId: string }[] }[];
}

const ORDERS = `#graphql
  query LedgerOrders($query: String!, $after: String) {
    orders(first: 25, after: $after, query: $query, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        updatedAt
        lineItems(first: 250) {
          nodes {
            id
            quantity
            variant { legacyResourceId inventoryItem { tracked } }
            originalTotalSet { shopMoney { amount } }
            discountAllocations { allocatedAmountSet { shopMoney { amount } } }
          }
        }
        fulfillments(first: 50) {
          id
          status
          createdAt
          location { id }
          fulfillmentLineItems(first: 250) { nodes { id quantity lineItem { id } } }
        }
        refunds(first: 50) {
          id
          createdAt
          refundLineItems(first: 250) {
            nodes { id quantity restockType restocked subtotalSet { shopMoney { amount } } lineItem { id } }
          }
        }
      }
    }
  }`;

const amount = (m: any) => String(m?.shopMoney?.amount ?? "0");

function orderOf(n: any): ShopifyOrder {
  return {
    id: n.id,
    updatedAt: n.updatedAt,
    lineItems: n.lineItems.nodes.map((l: any) => {
      const discounts = (l.discountAllocations ?? []).reduce((s: bigint, d: any) => s + toMicros(amount(d.allocatedAmountSet)), 0n);
      return {
        id: l.id,
        quantity: l.quantity,
        itemId: l.variant ? String(l.variant.legacyResourceId) : null,
        tracked: !!l.variant?.inventoryItem?.tracked,
        netTotal: fromMicros(toMicros(amount(l.originalTotalSet)) - discounts, 2),
      };
    }),
    fulfillments: (n.fulfillments ?? []).map((f: any) => ({
      id: f.id,
      status: f.status,
      createdAt: f.createdAt,
      locationId: f.location?.id ?? null,
      lines: f.fulfillmentLineItems.nodes.map((x: any) => ({ id: x.id, quantity: x.quantity, lineItemId: x.lineItem.id })),
    })),
    refunds: (n.refunds ?? []).map((r: any) => ({
      id: r.id,
      createdAt: r.createdAt,
      lines: r.refundLineItems.nodes.map((x: any) => ({
        id: x.id ?? null,
        quantity: x.quantity,
        restockType: x.restockType,
        restocked: !!x.restocked,
        subtotal: amount(x.subtotalSet),
        lineItemId: x.lineItem.id,
      })),
    })),
  };
}

/** One page of orders updated at or after `since`, oldest change first. */
export async function ordersUpdatedSince(
  graphql: AdminGraphql,
  since: string,
  after: string | null,
): Promise<{ orders: ShopifyOrder[]; next: string | null }> {
  const page: any = (await graphql(ORDERS, { query: `updated_at:>='${since}'`, after })).orders;
  return { orders: page.nodes.map(orderOf), next: page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null };
}

/** The key prefix of every sale an order line makes (one per fulfillment), which its returns look up. */
export const saleKeyPrefix = (lineItemGid: string) => `sale-${numericId(lineItemGid)}-`;

/**
 * The ledger events in one order (pure). Units leave when fulfilled (that is
 * when on-hand goes down; a POS sale is fulfilled at once): one sale per
 * fulfillment line, keyed by line and fulfillment line. Refund lines: a
 * restocked return puts units back into the lots its sales took them from,
 * a refund with no restock takes back revenue only; a cancelled line that
 * never left the store adds nothing. Fulfillments and refunds before the
 * ledger started, at another location, of custom items or of items Shopify
 * doesn't track are left out.
 */
export function orderEvents(order: ShopifyOrder, opts: { startedAt: string; locationId?: string }): LedgerEvent[] {
  const out: LedgerEvent[] = [];
  const lines = new Map(order.lineItems.map((l) => [l.id, l]));
  const fulfilled = new Map<string, number>();
  const counts = (lineItemId: string) => {
    const l = lines.get(lineItemId);
    return !!l && !!l.itemId && l.tracked;
  };
  for (const f of order.fulfillments) {
    if (f.status !== "SUCCESS") continue;
    if (opts.locationId && f.locationId && f.locationId !== opts.locationId) continue;
    for (const fl of f.lines) {
      fulfilled.set(fl.lineItemId, (fulfilled.get(fl.lineItemId) ?? 0) + fl.quantity);
      if (f.createdAt < opts.startedAt || fl.quantity <= 0 || !counts(fl.lineItemId)) continue;
      const line = lines.get(fl.lineItemId)!;
      const revenue = fromMicros((toMicros(line.netTotal) * BigInt(fl.quantity)) / BigInt(Math.max(1, line.quantity)), 2);
      out.push({ kind: "sale", key: `${saleKeyPrefix(fl.lineItemId)}${numericId(fl.id)}`, itemId: line.itemId!, quantity: fl.quantity, revenue, at: f.createdAt });
    }
  }
  for (const r of order.refunds) {
    if (r.createdAt < opts.startedAt) continue;
    for (const rl of r.lines) {
      if (!counts(rl.lineItemId)) continue;
      const line = lines.get(rl.lineItemId)!;
      const shipped = (fulfilled.get(rl.lineItemId) ?? 0) > 0;
      const restock = rl.restocked && (rl.restockType === "RETURN" || rl.restockType === "LEGACY_RESTOCK");
      // A cancelled line that never left the store: no units, and no revenue was ever counted.
      if (!shipped && (rl.restockType === "CANCEL" || !restock)) continue;
      out.push({
        kind: "return",
        key: `ret-${rl.id ? numericId(rl.id) : `${numericId(r.id)}-${numericId(rl.lineItemId)}`}`,
        itemId: line.itemId!,
        quantity: restock ? rl.quantity : 0,
        revenue: fromMicros(toMicros(rl.subtotal), 2),
        saleKey: saleKeyPrefix(rl.lineItemId),
        restock,
        at: r.createdAt,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- Cost per item (L6)

const INVENTORY_ITEM = `#graphql
  query LedgerInventoryItem($id: ID!) { productVariant(id: $id) { inventoryItem { id } } }`;

const SET_COST = `#graphql
  mutation LedgerSetCost($id: ID!, $input: InventoryItemInput!) {
    inventoryItemUpdate(id: $id, input: $input) { userErrors { field message } }
  }`;

/** Writes Shopify's "Cost per item" for a variant. The ledger's only write to Shopify. */
export function shopifyCostWriter(graphql: AdminGraphql): CostWriter {
  return {
    async setCost(itemId, cost) {
      const v: any = (await graphql(INVENTORY_ITEM, { id: variantGid(itemId) })).productVariant;
      if (!v?.inventoryItem?.id) throw new Error(`No variant ${itemId}`);
      const r: any = (await graphql(SET_COST, { id: v.inventoryItem.id, input: { cost } })).inventoryItemUpdate;
      if (r.userErrors.length) throw new Error(errors(r.userErrors));
    },
  };
}
