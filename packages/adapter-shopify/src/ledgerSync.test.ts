import { describe, expect, it } from "vitest";
import { orderEvents, ordersUpdatedSince, shopifyCostWriter, type ShopifyOrder } from "./ledgerSync";
import type { AdminGraphql } from "./setup/runSetup";

const LOC = "gid://shopify/Location/9";
const start = "2026-12-17T00:00:00Z";
const line = (id: number, quantity: number, netTotal: string, extra: Partial<ShopifyOrder["lineItems"][number]> = {}) => ({
  id: `gid://shopify/LineItem/${id}`,
  quantity,
  itemId: "1001",
  tracked: true,
  netTotal,
  ...extra,
});

function order(o: Partial<ShopifyOrder>): ShopifyOrder {
  return { id: "gid://shopify/Order/1", updatedAt: "2026-12-17T12:00:00Z", lineItems: [], fulfillments: [], refunds: [], ...o };
}

describe("orderEvents", () => {
  it("one sale per fulfillment line, when fulfilled, with the line's net revenue for those units", () => {
    const events = orderEvents(
      order({
        lineItems: [line(11, 3, "27.00"), line(12, 1, "5.00", { itemId: null }), line(13, 1, "4.00", { tracked: false })],
        fulfillments: [
          { id: "gid://shopify/Fulfillment/7", status: "SUCCESS", createdAt: "2026-12-17T10:00:00Z", locationId: LOC, lines: [{ id: "gid://shopify/FulfillmentLineItem/70", quantity: 2, lineItemId: "gid://shopify/LineItem/11" }, { id: "gid://shopify/FulfillmentLineItem/71", quantity: 1, lineItemId: "gid://shopify/LineItem/12" }, { id: "gid://shopify/FulfillmentLineItem/72", quantity: 1, lineItemId: "gid://shopify/LineItem/13" }] },
          { id: "gid://shopify/Fulfillment/8", status: "SUCCESS", createdAt: "2026-12-17T11:00:00Z", locationId: LOC, lines: [{ id: "gid://shopify/FulfillmentLineItem/80", quantity: 1, lineItemId: "gid://shopify/LineItem/11" }] },
          { id: "gid://shopify/Fulfillment/9", status: "CANCELLED", createdAt: "2026-12-17T11:00:00Z", locationId: LOC, lines: [{ id: "gid://shopify/FulfillmentLineItem/90", quantity: 1, lineItemId: "gid://shopify/LineItem/11" }] },
        ],
      }),
      { startedAt: start, locationId: LOC },
    );
    expect(events).toEqual([
      { kind: "sale", key: "sale-11-70", itemId: "1001", quantity: 2, revenue: "18.00", at: "2026-12-17T10:00:00Z" },
      { kind: "sale", key: "sale-11-80", itemId: "1001", quantity: 1, revenue: "9.00", at: "2026-12-17T11:00:00Z" },
    ]);
  });

  it("leaves out fulfillments before the ledger started and at another location", () => {
    const events = orderEvents(
      order({
        lineItems: [line(11, 2, "10.00")],
        fulfillments: [
          { id: "f1", status: "SUCCESS", createdAt: "2026-12-16T23:59:00Z", locationId: LOC, lines: [{ id: "fl1", quantity: 1, lineItemId: "gid://shopify/LineItem/11" }] },
          { id: "f2", status: "SUCCESS", createdAt: "2026-12-17T01:00:00Z", locationId: "gid://shopify/Location/10", lines: [{ id: "fl2", quantity: 1, lineItemId: "gid://shopify/LineItem/11" }] },
        ],
      }),
      { startedAt: start, locationId: LOC },
    );
    expect(events).toEqual([]);
  });

  it("refunds: a restocked return goes back to its sales, no restock takes back revenue, a cancelled unshipped line adds nothing", () => {
    const shipped = { id: "f1", status: "SUCCESS", createdAt: "2026-12-17T01:00:00Z", locationId: LOC, lines: [{ id: "fl1", quantity: 2, lineItemId: "gid://shopify/LineItem/11" }] };
    const events = orderEvents(
      order({
        lineItems: [line(11, 2, "10.00"), line(12, 1, "6.00")],
        fulfillments: [shipped],
        refunds: [
          {
            id: "gid://shopify/Refund/5",
            createdAt: "2026-12-17T05:00:00Z",
            lines: [
              { id: "gid://shopify/RefundLineItem/51", quantity: 1, restockType: "RETURN", restocked: true, subtotal: "5", lineItemId: "gid://shopify/LineItem/11" },
              { id: "gid://shopify/RefundLineItem/52", quantity: 1, restockType: "NO_RESTOCK", restocked: false, subtotal: "5.00", lineItemId: "gid://shopify/LineItem/11" },
              { id: "gid://shopify/RefundLineItem/53", quantity: 1, restockType: "CANCEL", restocked: true, subtotal: "6.00", lineItemId: "gid://shopify/LineItem/12" },
            ],
          },
        ],
      }),
      { startedAt: start },
    );
    expect(events.filter((e) => e.kind === "return")).toEqual([
      { kind: "return", key: "ret-51", itemId: "1001", quantity: 1, revenue: "5.00", saleKey: "sale-11-", restock: true, at: "2026-12-17T05:00:00Z" },
      { kind: "return", key: "ret-52", itemId: "1001", quantity: 0, revenue: "5.00", saleKey: "sale-11-", restock: false, at: "2026-12-17T05:00:00Z" },
    ]);
  });
});

describe("reading Shopify", () => {
  it("pages orders updated since the bookmark and works out each line's net total", async () => {
    const calls: any[] = [];
    const graphql: AdminGraphql = async (_q, vars) => {
      calls.push(vars);
      return {
        orders: {
          pageInfo: { hasNextPage: true, endCursor: "c2" },
          nodes: [
            {
              id: "o1",
              updatedAt: "2026-12-17T12:00:00Z",
              lineItems: { nodes: [{ id: "l1", quantity: 2, variant: { legacyResourceId: 1001, inventoryItem: { tracked: true } }, originalTotalSet: { shopMoney: { amount: "20.0" } }, discountAllocations: [{ allocatedAmountSet: { shopMoney: { amount: "2.5" } } }] }] },
              fulfillments: [],
              refunds: [],
            },
          ],
        },
      };
    };
    const page = await ordersUpdatedSince(graphql, "2026-12-17T00:00:00Z", null);
    expect(calls[0]).toEqual({ query: "updated_at:>='2026-12-17T00:00:00Z'", after: null });
    expect(page.next).toBe("c2");
    expect(page.orders[0]!.lineItems[0]).toEqual({ id: "l1", quantity: 2, itemId: "1001", tracked: true, netTotal: "17.50" });
  });

  it("writes Cost per item on the variant's inventory item", async () => {
    const calls: { name: string; vars: any }[] = [];
    const graphql: AdminGraphql = async (q, vars) => {
      const name = /(?:query|mutation) (\w+)/.exec(q)![1]!;
      calls.push({ name, vars });
      if (name === "LedgerInventoryItem") return { productVariant: { inventoryItem: { id: "gid://shopify/InventoryItem/77" } } };
      return { inventoryItemUpdate: { userErrors: [] } };
    };
    await shopifyCostWriter(graphql).setCost("1001", "2.75");
    expect(calls[1]).toEqual({ name: "LedgerSetCost", vars: { id: "gid://shopify/InventoryItem/77", input: { cost: "2.75" } } });
  });
});
