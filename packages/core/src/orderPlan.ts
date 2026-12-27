/**
 * Build order's rules (architecture.md, "Build order"): what to buy from one
 * distributor, and how much. Fixed rules, no AI: the same inputs always give
 * the same list. It only suggests; a person decides every line. It never
 * changes stock, and MOQ only flags (P1).
 */

import { toMicros } from "./money";

export interface OrderRules {
  /** Days of cover added to the days until the next order. */
  bufferDays: number;
  /** A pack that would make the stock last longer than this isn't suggested. */
  maxCoverDays: number;
  /** An item barely sells when it is under both of these: units per 30 recent days, and units in 12 months. */
  barelyPerMonth: number;
  barelyPerYear: number;
  /** A steady seller sells at least this many units per 30 recent days. */
  steadyPerMonth: number;
  /** With a budget, steady sellers get this many days of stock before profit decides. */
  steadyDays: number;
}

export const DEFAULT_ORDER_RULES: OrderRules = {
  bufferDays: 7,
  maxCoverDays: 120,
  barelyPerMonth: 1,
  barelyPerYear: 8,
  steadyPerMonth: 5,
  steadyDays: 14,
};

export interface OrderInputs {
  daysToNextOrder: number;
  /** The recent sales window's length. */
  recentDays: number;
  /** Decimal text; none or blank = no limit. */
  budget?: string | null;
}

export interface OrderItem {
  itemId: string;
  /** Shopify's on-hand count; null when stock isn't tracked. */
  onHand: number | null;
  /** What the buyer counted on the shelf, for this plan only. Replaces on hand. */
  shelfCount?: number | null;
  /** Units on sent plans that haven't arrived. */
  onOrder?: number;
  /** Of those, units ordered for linked customer requests. */
  heldForRequests?: number;
  /** Units of open confirmed customer requests no sent plan covers. */
  requested?: number;
  /** Units sold in the recent window and in the last 12 months, net of returns. */
  recentUnits: number;
  yearUnits: number;
  /** Decimal text per unit. */
  unitCost: string | null;
  price: string | null;
  packSize?: number | null;
  moq?: number | null;
  mustHave?: boolean;
  /**
   * The product carries this distributor as its Shopify Vendor, but nothing
   * shows it was ever bought from them, while other products have offers.
   */
  vendorOnly?: boolean;
  /** The quantity a person set on this line. It stays as it is, and the budget pays for it first. */
  fixedQty?: number | null;
}

/**
 * - order: there is something to buy.
 * - enough: the stock covers the period.
 * - your_call: out of stock, but one pack would last too long. No quantity filled in; the buyer decides.
 * - slow: left out, because it barely sells or a pack would last too long.
 * - vendor_only: known only by its Vendor, so the distributor may not sell it. No quantity filled in.
 * - bring_back: no stock and no recent sales, but it sold earlier in the year. No quantity filled in.
 */
export type OrderStatus = "order" | "enough" | "your_call" | "slow" | "vendor_only" | "bring_back";

export interface OrderLine {
  itemId: string;
  status: OrderStatus;
  dailySales: number;
  available: number;
  packSize: number;
  /** What the rules say is needed: the plan line's suggested quantity. The budget never changes it (P3). */
  needed: number;
  /** Where the approved quantity starts: `needed`, cut to the budget when there is one. A person can change it. */
  approved: number;
  steady: boolean;
  belowMoq: boolean;
  /** No cost: left out of the total and the budget. */
  noCost: boolean;
  /** Shopify shows less than zero on hand; counted as 0. */
  negativeStock: boolean;
  /** Shopify doesn't track this product's stock and nobody counted the shelf; counted as 0. */
  unknownStock: boolean;
}

/**
 * - new: no sales in 12 months, so nothing is known about it. It uses the order's new-item share.
 * - bring_back: sold in the past year, but out of stock with no recent sales. Added up apart, with no limit.
 * - known: everything else, and anything a customer asked for.
 */
export type ItemKind = "new" | "bring_back" | "known";

export function itemKind(i: Pick<OrderItem, "onHand" | "shelfCount" | "requested" | "recentUnits" | "yearUnits">): ItemKind {
  if ((i.requested ?? 0) > 0) return "known";
  if (i.recentUnits <= 0 && i.yearUnits <= 0) return "new";
  const shelf = i.shelfCount ?? i.onHand;
  return shelf !== null && shelf <= 0 && i.recentUnits <= 0 ? "bring_back" : "known";
}

/** Days the stock lasts with `ordered` more units, or null when nothing sells. */
export const coverDays = (line: Pick<OrderLine, "available" | "dailySales">, ordered: number): number | null =>
  line.dailySales > 0 ? (line.available + ordered) / line.dailySales : null;

export const isBelowMoq = (quantity: number, moq: number | null | undefined): boolean => quantity > 0 && !!moq && quantity < moq;

const EPS = 1e-9;
const blank = (v: string | null | undefined): boolean => !v?.trim();

function check(i: OrderItem, name: string, n: number | null | undefined, min = 0): void {
  if (n !== null && n !== undefined && (!Number.isInteger(n) || n < min)) throw new Error(`${name} of ${i.itemId} must be a whole number of at least ${min}: ${n}`);
}

function lineFor(i: OrderItem, inputs: OrderInputs, rules: OrderRules): OrderLine {
  check(i, "Pack size", i.packSize, 1);
  check(i, "Shelf count", i.shelfCount);
  check(i, "On order", i.onOrder);
  check(i, "Requested units", i.requested);
  check(i, "Quantity", i.fixedQty);
  const recent = Math.max(0, i.recentUnits);
  const year = Math.max(0, i.yearUnits, recent);
  const requested = i.requested ?? 0;
  const packSize = i.packSize ?? 1;
  const shelf = Math.max(0, i.shelfCount ?? i.onHand ?? 0);
  const unknownStock = i.onHand === null && i.shelfCount == null;
  const out = shelf === 0 && !unknownStock;
  const recentPace = recent / inputs.recentDays;
  // An empty shelf sells nothing, so its recent pace alone would hide the demand.
  const dailySales = out ? Math.max(recentPace, year / 365) : recentPace;
  const available = shelf + Math.max(0, (i.onOrder ?? 0) - (i.heldForRequests ?? 0));
  const line: OrderLine = {
    itemId: i.itemId,
    status: "enough",
    dailySales,
    available,
    packSize,
    needed: 0,
    approved: 0,
    steady: recentPace * 30 >= rules.steadyPerMonth - EPS,
    belowMoq: false,
    noCost: blank(i.unitCost),
    negativeStock: i.shelfCount == null && (i.onHand ?? 0) < 0,
    unknownStock,
  };
  const wanted = requested > 0 || !!i.mustHave;
  if (!wanted && i.vendorOnly) return { ...line, status: "vendor_only" };
  // Gone for a while: the buyer decides, unless some is already on its way.
  if (!wanted && out && recent === 0) return { ...line, status: available > 0 ? "enough" : year > 0 ? "bring_back" : "slow" };
  // A must-have with no sales to go by starts at one pack.
  if (i.mustHave && !available && !dailySales && !requested) return { ...line, status: "order", needed: packSize, approved: packSize };
  const raw = Math.max(0, dailySales * (inputs.daysToNextOrder + rules.bufferDays) - available + requested);
  if (raw <= EPS) return line;
  let packs = Math.ceil(raw / packSize - EPS);
  if (!wanted) {
    if (recentPace * 30 < rules.barelyPerMonth - EPS && year < rules.barelyPerYear) return { ...line, status: "slow" };
    while (packs > 0 && (available + packs * packSize) / dailySales > rules.maxCoverDays + EPS) packs--;
    if (!packs) return { ...line, status: out ? "your_call" : "slow" };
  }
  const needed = packs * packSize;
  return { ...line, status: "order", needed, approved: needed };
}

/** The units expected to sell out of `stock` when demand averages `mean` (Poisson). */
function expectedSold(mean: number, stock: number): number {
  // Past this, e^-mean is too small for a number to hold, and demand this large hardly strays from its average.
  if (mean > 700) return Math.min(mean, stock);
  let p = Math.exp(-mean);
  let atMost = p;
  let sold = 0;
  for (let k = 1; k <= stock; k++) {
    sold += 1 - atMost;
    p *= mean / k;
    atMost += p;
  }
  return Math.min(sold, mean);
}

/**
 * What the units a line adds are expected to bring in over `days`, in
 * dollars: the sales the order makes possible, not those the stock already
 * covers. Units customers asked for count as sold. An item with no sales to go
 * by and no request brings in nothing, and neither does one with no price.
 */
export function expectedBack(line: Pick<OrderLine, "available" | "dailySales" | "approved">, item: Pick<OrderItem, "price" | "requested">, days: number): number {
  if (blank(item.price)) return 0;
  const asked = item.requested ?? 0;
  const sold = (stock: number) => Math.min(asked, stock) + expectedSold(line.dailySales * days, Math.max(0, stock - asked));
  return (sold(line.available + line.approved) - sold(line.available)) * (Number(toMicros(item.price!)) / 1e6);
}

/**
 * The suggested order. Without a budget each line gets what it needs. With
 * one, money goes pack by pack, never above what a line needs: first enough
 * for every customer request, then must-haves, then about two weeks of stock
 * for steady sellers (fastest first), then wherever the next pack is expected
 * to earn the most gross profit per dollar. Money left after that goes to the needed items with no
 * expected profit, such as one with no selling price, shortest cover first.
 * Quantities a person set are kept and paid for before any of that, so only
 * they can take the total over the budget.
 */
export function suggestOrder(items: OrderItem[], inputs: OrderInputs, rules: OrderRules = DEFAULT_ORDER_RULES): OrderLine[] {
  if (!(inputs.recentDays > 0) || !(inputs.daysToNextOrder >= 0)) throw new Error("The sales window and the days until the next order must be positive.");
  const seen = new Set<string>();
  for (const i of items) {
    if (seen.has(i.itemId)) throw new Error(`Product ${i.itemId} is listed twice`);
    seen.add(i.itemId);
  }
  const lines = items.map((i) => lineFor(i, inputs, rules));
  lines.forEach((l, n) => (l.approved = items[n]!.fixedQty ?? l.approved));
  if (!blank(inputs.budget)) fitBudget(items, lines, inputs, rules);
  return lines.map((l, n) => ({ ...l, belowMoq: isBelowMoq(l.approved, items[n]!.moq) }));
}

function fitBudget(items: OrderItem[], lines: OrderLine[], inputs: OrderInputs, rules: OrderRules): void {
  let left = toMicros(inputs.budget!);
  items.forEach((i, n) => {
    if (i.fixedQty != null && !lines[n]!.noCost) left -= toMicros(i.unitCost!) * BigInt(i.fixedQty);
  });
  const days = inputs.daysToNextOrder + rules.bufferDays;
  const open = items.flatMap((item, n) => {
    const line = lines[n]!;
    if (!line.needed || line.noCost || item.fixedQty != null) return [];
    line.approved = 0;
    const cost = toMicros(item.unitCost!);
    const mean = line.dailySales * days + (item.requested ?? 0);
    const margin = blank(item.price) ? 0 : Number(toMicros(item.price!) - cost);
    /** Expected gross profit per dollar of the next pack. */
    const gain = () => {
      if (cost <= 0n) return Infinity;
      const stock = line.available + line.approved;
      return ((expectedSold(mean, stock + line.packSize) - expectedSold(mean, stock)) * margin) / (Number(cost) * line.packSize);
    };
    return [{ item, line, pack: cost * BigInt(line.packSize), mean, gain }];
  });
  type Open = (typeof open)[number];
  const byId = (a: Open, b: Open) => (a.item.itemId < b.item.itemId ? -1 : 1);
  const buy = (o: Open): boolean => {
    if (o.line.approved >= o.line.needed || o.pack > left) return false;
    o.line.approved += o.line.packSize;
    left -= o.pack;
    return true;
  };
  const byGain = (list: Open[]) => list.map((o) => ({ o, g: o.gain() })).sort((a, b) => (b.g === a.g ? byId(a.o, b.o) : b.g > a.g ? 1 : -1)).map((x) => x.o);
  const requested = (o: Open) => o.item.requested ?? 0;
  for (const o of byGain(open.filter((x) => requested(x) > 0))) while (o.line.approved < requested(o) && buy(o));
  for (const o of byGain(open.filter((x) => x.item.mustHave))) while (buy(o));
  for (const o of open.filter((x) => x.line.steady).sort((a, b) => b.line.dailySales - a.line.dailySales || byId(a, b))) {
    const enough = o.line.dailySales * rules.steadyDays + requested(o) - EPS;
    while (o.line.available + o.line.approved < enough && buy(o));
  }
  // An item's gain changes only when a pack of it is bought.
  const gains = open.map((o) => ({ o, g: o.gain() }));
  for (;;) {
    let best: (typeof gains)[number] | null = null;
    for (const x of gains) {
      if (x.o.line.approved >= x.o.line.needed || x.o.pack > left) continue;
      if (x.g > 0 && (!best || x.g > best.g || (x.g === best.g && byId(x.o, best.o) < 0))) best = x;
    }
    if (!best) break;
    buy(best.o);
    best.g = best.o.gain();
  }
  const cover = (o: Open) => coverDays(o.line, o.line.approved) ?? Infinity;
  for (const o of open.filter((x) => x.line.approved < x.line.needed).sort((a, b) => cover(a) - cover(b) || byId(a, b))) while (buy(o));
}

/** Below this many days of cover, an item with nothing ordered is offered as an add-on. */
export const ADD_ON_DAYS = 30;

/**
 * Items to fill up an order that is under the distributor's minimum or has
 * budget left: they sell, nothing is ordered of them, and they would run out
 * within ADD_ON_DAYS. Lowest cover first.
 */
export function addOns(lines: OrderLine[]): OrderLine[] {
  const cover = (l: OrderLine) => coverDays(l, 0) ?? Infinity;
  return lines
    .filter((l) => !l.approved && (l.status === "order" || l.status === "enough") && cover(l) < ADD_ON_DAYS)
    .sort((a, b) => cover(a) - cover(b) || (a.itemId < b.itemId ? -1 : 1));
}
