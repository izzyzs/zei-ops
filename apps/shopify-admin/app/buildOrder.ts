import {
  addOns, coverDays, DEFAULT_ORDER_RULES, expectedBack, perUnit, planLineAmount, requestsCovered, suggestOrder, sumMoney, toMicros,
  type OnOrder, type OrderItem, type OrderLine, type PlanLine,
} from "@zei-ops/core";

/**
 * The Build order screen's working state: what the server read, what the
 * buyer changed, and the order that comes out. Pure, and run in the browser,
 * so the list follows every change at once. Nothing is saved until Save.
 */

/** One product as the server sends it. */
export interface BuyItem {
  itemId: string;
  title: string;
  sku?: string;
  barcode?: string;
  price: string | null;
  onHand: number | null;
  recentUnits: number;
  yearUnits: number;
  /** This distributor's current offer. */
  offer?: { ref: string; unitCost: string; priceDate: string; old: boolean; vendorItemId?: string; moq?: number };
  costPerItem: string | null;
  packSize: number;
  /** Nobody has given a pack size yet, so 1 is a guess. */
  packUnknown?: boolean;
  inactive?: "archived" | "draft";
  vendorOnly: boolean;
  cheaper?: { name: string; unitCost: string };
}

export interface BuyRequest {
  ref: string;
  quantity: number;
  requestedAt: string;
}

/** What the buyer changed on one product. */
export interface Edit {
  /** The quantity to order, once a person set it. */
  qty?: number;
  shelf?: number;
  /** As typed. */
  cost?: string;
  perDozen?: boolean;
  pack?: number;
  must?: boolean;
  /** Needed now, but not on the order when it was saved. */
  fresh?: boolean;
  /** What the distributor's price was when the order was saved, when it has changed since. */
  was?: string;
}
export type Edits = Record<string, Edit>;

export interface BuyInputs {
  days: number;
  recentDays: number;
  budget: string;
}

export interface BuyData {
  items: BuyItem[];
  onOrder: Record<string, OnOrder>;
  requests: Record<string, BuyRequest[]>;
  orderMinimum?: string;
  /** Days from the invoice until it is due; 0 when paid upfront or on delivery. Left out when nobody has said. */
  daysToPay?: number;
  noPaybackTarget?: boolean;
}

/** How much of the order's bill its own sales are expected to bring in by the due date. A guide; it never blocks an order. */
export interface Payback {
  /** Days from today: the days to pay, or with none, the days until the next order. */
  days: number;
  /** Dollars. */
  back: string;
  /** Of the total, in whole percent. */
  percent: number;
}

export const isPrice = (t: string | undefined): t is string => !!t && /^\d{1,7}(\.\d{1,2})?$/.test(t.trim());
const positive = (cost: string | null | undefined) => (cost && toMicros(cost) > 0n ? cost : null);
/** The cost before anyone types one: this distributor's offer, else Cost per item. */
export const knownCost = (i: BuyItem): string | null => i.offer?.unitCost ?? positive(i.costPerItem);
/** The cost the rules use, per unit. */
export const costOf = (i: BuyItem, e: Edit | undefined): string | null => (isPrice(e?.cost) ? (e.perDozen ? perUnit(e.cost.trim()) : e.cost.trim()) : knownCost(i));

export interface Row {
  item: BuyItem;
  edit: Edit;
  line: OrderLine;
  cost: string | null;
  /** The line's cost in cents; null when unknown. */
  amount: string | null;
  coverNow: number | null;
  coverAfter: number | null;
  onOrder?: OnOrder;
  requests: BuyRequest[];
}

export type Section = "order" | "bring_back" | "vendor_only" | "your_call" | "enough" | "slow";

export interface Order {
  sections: Record<Section, Row[]>;
  total: string;
  products: number;
  units: number;
  /** Ordered lines with no cost, so not in the total. */
  withoutCost: number;
  /** How far under the distributor's minimum the total is, in dollars. */
  shortOfMinimum: string | null;
  /** Dollars the total is over the budget; only quantities a person set can cause it. */
  overBudget: string | null;
  budgetLeft: string | null;
  addOns: Row[];
  /** Left out for a distributor with no payback target or no days to pay, and while nothing with a cost is ordered. */
  payback: Payback | null;
}

const dollars = (micros: bigint) => (Number(micros) / 1e6).toFixed(2);

function ruleItem(i: BuyItem, e: Edit, data: BuyData): OrderItem {
  const o = data.onOrder[i.itemId];
  return {
    itemId: i.itemId,
    onHand: i.onHand,
    shelfCount: e.shelf ?? null,
    onOrder: o?.units ?? 0,
    heldForRequests: o?.held ?? 0,
    requested: (data.requests[i.itemId] ?? []).reduce((n, r) => n + r.quantity, 0),
    recentUnits: i.recentUnits,
    yearUnits: i.yearUnits,
    unitCost: costOf(i, e),
    price: i.price,
    packSize: e.pack ?? i.packSize,
    moq: i.offer?.moq ?? null,
    mustHave: e.must ?? false,
    vendorOnly: i.vendorOnly,
    fixedQty: e.qty ?? null,
  };
}

export function buildOrder(data: BuyData, edits: Edits, inputs: BuyInputs): Order {
  const budget = isPrice(inputs.budget) ? inputs.budget.trim() : null;
  const asked = data.items.map((i) => ruleItem(i, edits[i.itemId] ?? {}, data));
  const lines = suggestOrder(asked, { daysToNextOrder: inputs.days, recentDays: inputs.recentDays, budget }, DEFAULT_ORDER_RULES);
  const rows = data.items.map((item, n): Row => {
    const edit = edits[item.itemId] ?? {};
    const line = lines[n]!;
    const cost = costOf(item, edit);
    return {
      item,
      edit,
      line,
      cost,
      amount: planLineAmount({ approvedQty: line.approved, ...priceFields(item, edit) }),
      coverNow: coverDays(line, 0),
      coverAfter: coverDays(line, line.approved),
      ...(data.onOrder[item.itemId] ? { onOrder: data.onOrder[item.itemId] } : {}),
      requests: data.requests[item.itemId] ?? [],
    };
  });
  const sections: Order["sections"] = { order: [], bring_back: [], vendor_only: [], your_call: [], enough: [], slow: [] };
  // A line the buyer put a quantity on is part of the order, wherever the rules would list it.
  for (const r of rows) sections[r.edit.qty !== undefined ? "order" : r.line.status].push(r);
  const byName = (a: Row, b: Row) => a.item.title.localeCompare(b.item.title);
  for (const list of Object.values(sections)) list.sort(byName);
  sections.bring_back.sort((a, b) => b.item.yearUnits - a.item.yearUnits || byName(a, b));
  sections.vendor_only.sort((a, b) => b.item.recentUnits - a.item.recentUnits || byName(a, b));

  const ordered = rows.filter((r) => r.line.approved > 0);
  const total = sumMoney(ordered.flatMap((r) => (r.amount ? [r.amount] : [])));
  const t = toMicros(total);
  const min = data.orderMinimum ? toMicros(data.orderMinimum) : 0n;
  const left = budget === null ? null : toMicros(budget) - t;
  const byId = new Map(rows.map((r) => [r.item.itemId, r]));
  const room = t < min || (left !== null && left > 0n);
  const payDays = data.daysToPay || inputs.days;
  const back = rows.reduce((sum, r, n) => sum + (r.amount ? expectedBack(r.line, asked[n]!, payDays) : 0), 0);
  return {
    sections,
    total,
    payback: data.noPaybackTarget || data.daysToPay === undefined || t <= 0n ? null : { days: payDays, back: back.toFixed(2), percent: Math.round((back / (Number(t) / 1e6)) * 100) },
    products: ordered.length,
    units: ordered.reduce((n, r) => n + r.line.approved, 0),
    withoutCost: ordered.filter((r) => !r.amount).length,
    shortOfMinimum: t < min ? dollars(min - t) : null,
    overBudget: left !== null && left < 0n ? dollars(-left) : null,
    budgetLeft: left !== null && left >= 0n ? dollars(left) : null,
    addOns: room ? addOns(lines).map((l) => byId.get(l.itemId)!).filter((r) => !sections.order.includes(r)) : [],
  };
}

function priceFields(i: BuyItem, e: Edit): Pick<PlanLine, "unitCost" | "dozenPrice"> {
  const cost = costOf(i, e);
  if (!cost) return {};
  const unitCost = sumMoney([cost]);
  return isPrice(e.cost) && e.perDozen ? { unitCost, dozenPrice: sumMoney([e.cost]) } : { unitCost };
}

/** The lines a save keeps: everything ordered or needed, and everything the buyer touched. */
export function planLines(order: Order): PlanLine[] {
  const rows = Object.values(order.sections).flat();
  return rows
    .filter((r) => r.line.approved > 0 || r.line.needed > 0 || Object.entries(r.edit).some(([k, v]) => k !== "fresh" && k !== "was" && v !== undefined && v !== false))
    .map((r) => ({
      itemId: r.item.itemId,
      suggestedQty: r.line.needed,
      approvedQty: r.line.approved,
      ...(r.item.offer && !isPrice(r.edit.cost) ? { offerRef: r.item.offer.ref } : {}),
      ...priceFields(r.item, r.edit),
      belowMoq: r.line.belowMoq,
      packSize: r.line.packSize,
      ...(r.edit.must ? { mustHave: true } : {}),
      ...(r.edit.shelf !== undefined ? { shelfCount: r.edit.shelf } : {}),
      requestRefs: requestsCovered(r.requests, r.line.approved).map((x) => x.ref),
    }));
}

/**
 * The buyer's changes as a saved draft has them. Every saved quantity counts
 * as set by a person, so reopening shows the order as it was saved. Items the
 * rules want now that weren't on it come in at 0, marked `fresh`.
 */
export function editsFromPlan(data: BuyData, lines: PlanLine[], inputs: BuyInputs): Edits {
  const items = new Map(data.items.map((i) => [i.itemId, i]));
  const edits: Edits = {};
  for (const l of lines) {
    const item = items.get(l.itemId);
    if (!item) continue;
    const e: Edit = { qty: l.approvedQty };
    if (l.shelfCount !== undefined) e.shelf = l.shelfCount;
    if (l.mustHave) e.must = true;
    if (l.packSize && l.packSize !== item.packSize) e.pack = l.packSize;
    if (l.dozenPrice) Object.assign(e, { cost: l.dozenPrice, perDozen: true });
    else if (l.unitCost && toMicros(l.unitCost) !== toMicros(sumMoney([knownCost(item) ?? "0"]))) {
      // A price that came from their offer follows the offer; one a person typed, or Cost per item, is kept.
      if (l.offerRef && item.offer) e.was = l.unitCost;
      else e.cost = l.unitCost;
    }
    edits[l.itemId] = e;
  }
  const now = buildOrder(data, edits, { ...inputs, budget: "" });
  for (const r of now.sections.order) if (!edits[r.item.itemId]) edits[r.item.itemId] = { qty: 0, fresh: true };
  return edits;
}

/** Lets the rules fill in every quantity again, keeping counts, prices, packs and must-haves. */
export const recalculate = (edits: Edits): Edits => Object.fromEntries(Object.entries(edits).map(([id, { qty: _q, fresh: _f, ...rest }]) => [id, rest]));
