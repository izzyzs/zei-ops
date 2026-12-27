/**
 * Saved order plans: how many units are on order, which customer requests a
 * plan covers, and small helpers for the Build order screen
 * (architecture.md, "Build order screen"). Pure functions; the adapter reads
 * and writes the records.
 */

import { fingerprint } from "./handles";
import { fromMicros, sumMoney, toMicros } from "./money";
import { offerRows } from "./productCosts";
import { countsForOrdering, type CustomerRequest } from "./requests";
import type { SupplierOffer } from "./types";

export type PlanStatus = "draft" | "sent" | "received" | "cancelled";

/** The most lines one plan can hold: Shopify's limit on a list of references. */
export const MAX_PLAN_LINES = 1024;

/** A sent plan stops counting as on order after this many days. */
export const ON_ORDER_DAYS = 30;

/** A product that isn't in the store yet, as the buyer typed it. */
export interface TypedProduct {
  name: string;
  itemNumber?: string;
}

export const TYPED_LIMITS = { name: 200, itemNumber: 60 } as const;
const oneLine = (t: string | undefined) => (t ?? "").replace(/\s+/g, " ").trim();

/** The name and item number as they are saved, or null when there is no name or one is too long. */
export function cleanTyped(t: { name: string; itemNumber?: string }): TypedProduct | null {
  const [name, itemNumber] = [oneLine(t.name), oneLine(t.itemNumber)];
  if (!name || name.length > TYPED_LIMITS.name || itemNumber.length > TYPED_LIMITS.itemNumber) return null;
  return { name, ...(itemNumber ? { itemNumber } : {}) };
}

/** What stands in for the item id of a typed product. The same name and number always give the same one. */
export const typedItemId = (t: TypedProduct): string => `typed-${fingerprint(JSON.stringify([oneLine(t.name).toLowerCase(), oneLine(t.itemNumber).toLowerCase()]))}`;
export const isTypedId = (itemId: string): boolean => itemId.startsWith("typed-");

export interface PlanLine {
  /** The store's item, or `typedItemId` for a product that isn't in the store yet. */
  itemId: string;
  typed?: TypedProduct;
  /** It used the new-item share: no sales in 12 months, and no customer asked for it. */
  newItem?: boolean;
  /** The offer the price came from, as the adapter names it. Opaque to core. */
  offerRef?: string;
  suggestedQty: number;
  approvedQty: number;
  /** Per unit, at the time of the plan. */
  unitCost?: string;
  /** Set when the price was typed per dozen; the order then uses it as typed. */
  dozenPrice?: string;
  belowMoq: boolean;
  packSize?: number;
  mustHave?: boolean;
  shelfCount?: number;
  /** The customer requests this line covers, as the adapter names them. Opaque to core. */
  requestRefs: string[];
  /** Units that had arrived when the plan was marked received. */
  receivedQty?: number;
}

export interface OrderPlan {
  handle: string;
  distributorHandle: string;
  status: PlanStatus;
  plannedDate: string; // YYYY-MM-DD
  daysToNextOrder: number;
  recentDays?: number;
  budget?: string;
  /** Whole percent of the budget (or of the total, without one) for new items. */
  newItemShare?: number;
  /** ISO date-time; set when the plan is marked sent. */
  sentAt?: string;
  notes?: string;
  lines: PlanLine[];
}

/** One product's units on one invoice from a distributor. */
export interface ArrivedUnits {
  distributorHandle: string;
  itemId: string;
  units: number;
  /** When the invoice was opened in the app, ISO date-time. */
  openedAt: string;
}

export const planHandle = (distributorHandle: string, date: string, n: number) => `plan-${distributorHandle}-${date}-${n}`;
const lineKey = (plan: string, itemId: string) => `${plan}-v${itemId}`;

const NEXT: Record<PlanStatus, PlanStatus[]> = { draft: ["sent", "cancelled"], sent: ["received", "cancelled", "draft"], received: ["sent"], cancelled: ["draft"] };
/** Whether a plan can go from one status to another. Every step has a way back, so a wrong tap can be undone. */
export const canChangeStatus = (from: PlanStatus, to: PlanStatus): boolean => NEXT[from].includes(to);

const DAY_MS = 86_400_000;
/** A sent plan whose units no longer count as on order at this time. */
export const planExpired = (p: Pick<OrderPlan, "sentAt">, now: Date): boolean => !p.sentAt || now.getTime() - Date.parse(p.sentAt) > ON_ORDER_DAYS * DAY_MS;

/**
 * Units that arrived for each plan line: every invoice opened after a plan
 * was sent counts toward that distributor's plans, oldest plan first. A plan
 * that had expired when the invoice was opened comes after the others, so a
 * forgotten one can't take a newer order's delivery. A plan already marked
 * received takes only what had arrived by then. Keys are `{plan}-v{item}`.
 */
export function arrivedByLine(plans: OrderPlan[], arrivals: ArrivedUnits[]): Map<string, number> {
  const out = new Map<string, number>();
  const live = plans.filter((p) => p.sentAt && (p.status === "sent" || p.status === "received")).sort((a, b) => Date.parse(a.sentAt!) - Date.parse(b.sentAt!) || a.handle.localeCompare(b.handle));
  for (const a of [...arrivals].sort((x, y) => Date.parse(x.openedAt) - Date.parse(y.openedAt))) {
    let left = a.units;
    const opened = new Date(a.openedAt);
    for (const p of [...live.filter((x) => !planExpired(x, opened)), ...live.filter((x) => planExpired(x, opened))]) {
      if (left <= 0) break;
      if (p.distributorHandle !== a.distributorHandle || Date.parse(p.sentAt!) > Date.parse(a.openedAt)) continue;
      const line = p.lines.find((l) => l.itemId === a.itemId);
      if (!line) continue;
      const key = lineKey(p.handle, a.itemId);
      const had = out.get(key) ?? 0;
      const takes = Math.min(left, (p.status === "received" ? (line.receivedQty ?? line.approvedQty) : line.approvedQty) - had);
      if (takes <= 0) continue;
      out.set(key, had + takes);
      left -= takes;
    }
  }
  return out;
}

/** An open customer request a plan line can link to. */
export type LinkedRequest = Pick<CustomerRequest, "quantity" | "requestedAt">;
/** Open requests by the name a plan line links them with. */
export type OpenRequests = Map<string, LinkedRequest>;

/** The requests `quantity` units cover in full, oldest first. */
export function requestsCovered<R extends LinkedRequest>(requests: R[], quantity: number): R[] {
  let left = quantity;
  return [...requests]
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
    .filter((r) => {
      if (r.quantity > left) return false;
      left -= r.quantity;
      return true;
    });
}

const linked = (l: PlanLine, open: OpenRequests) => [...new Set(l.requestRefs)].flatMap((ref) => (open.has(ref) ? [{ ref, ...open.get(ref)! }] : []));

export interface OnOrder {
  units: number;
  /** Of those, units ordered for linked customer requests that are still open. */
  held: number;
  orders: { planHandle: string; distributorHandle: string; sentAt: string; units: number }[];
}

/** Units of each product on sent plans that haven't arrived. */
export function onOrder(plans: OrderPlan[], arrivals: ArrivedUnits[], open: OpenRequests, now: Date): Map<string, OnOrder> {
  const arrived = arrivedByLine(plans, arrivals);
  const out = new Map<string, OnOrder>();
  for (const p of plans) {
    if (p.status !== "sent" || planExpired(p, now)) continue;
    for (const l of p.lines) {
      const units = l.approvedQty - (arrived.get(lineKey(p.handle, l.itemId)) ?? 0);
      if (units <= 0) continue;
      const o = out.get(l.itemId) ?? { units: 0, held: 0, orders: [] };
      o.units += units;
      o.held += Math.min(units, linked(l, open).reduce((n, r) => n + r.quantity, 0));
      o.orders.push({ planHandle: p.handle, distributorHandle: p.distributorHandle, sentAt: p.sentAt!, units });
      out.set(l.itemId, o);
    }
  }
  return out;
}

/**
 * The open requests that don't count again: their units are on order, or
 * enough of the item arrived for them (oldest request first). A request on a
 * cancelled or expired plan, or on one marked received without enough of the
 * item, isn't among them. `receivedLines` are lines of plans marked received,
 * however old, that link to an open request.
 */
export function coveredRequests(plans: OrderPlan[], receivedLines: PlanLine[], arrivals: ArrivedUnits[], open: OpenRequests, now: Date): Set<string> {
  const arrived = arrivedByLine(plans, arrivals);
  const out = new Set<string>();
  const cover = (l: PlanLine, units: number) => {
    for (const r of requestsCovered(linked(l, open), units)) out.add(r.ref);
  };
  for (const l of receivedLines) cover(l, l.receivedQty ?? 0);
  for (const p of plans) if (p.status === "sent") for (const l of p.lines) cover(l, planExpired(p, now) ? (arrived.get(lineKey(p.handle, l.itemId)) ?? 0) : l.approvedQty);
  return out;
}

/** Units that arrived for one plan's lines, by product. */
export function arrivedFor(plan: OrderPlan, plans: OrderPlan[], arrivals: ArrivedUnits[]): Map<string, number> {
  const arrived = arrivedByLine([...plans.filter((p) => p.handle !== plan.handle), plan], arrivals);
  return new Map(plan.lines.map((l) => [l.itemId, arrived.get(lineKey(plan.handle, l.itemId)) ?? 0]));
}

/**
 * The plan as it is marked received: each line keeps what has arrived. A
 * typed product can't be matched to what was received, because its store item
 * was only made on arrival, so it is taken to have come in full.
 */
export function markReceived<P extends OrderPlan>(plan: P, plans: OrderPlan[], arrivals: ArrivedUnits[]): P {
  const arrived = arrivedFor(plan, plans, arrivals);
  return { ...plan, status: "received", lines: plan.lines.map((l) => ({ ...l, receivedQty: l.typed ? l.approvedQty : (arrived.get(l.itemId) ?? 0) })) };
}

/** The plan set back from received to sent. */
export function reopenReceived<P extends OrderPlan>(plan: P): P {
  return { ...plan, status: "sent", lines: plan.lines.map(({ receivedQty: _, ...l }) => l) };
}

export interface NotInCatalog {
  barcode?: string;
  link?: string;
  /** Descriptions given with the requests. */
  notes: string[];
  photos: string[];
  requests: number;
  units: number;
  /** The requests themselves, by the name a plan line links them with. */
  asked: { ref: string; quantity: number; requestedAt: string }[];
}

/** Open confirmed requests for products the store doesn't carry. Those with the same barcode or the same link count together (Q2 leaves unconfirmed ones out). */
export function notInCatalog<R extends CustomerRequest>(requests: R[], refOf: (r: R) => string = (r) => r.handle): NotInCatalog[] {
  const groups = new Map<string, NotInCatalog>();
  for (const r of requests) {
    if (r.itemId || !countsForOrdering(r)) continue;
    const key = r.barcode ? `barcode:${r.barcode}` : r.link ? `link:${r.link}` : `one:${r.handle}`;
    const g = groups.get(key) ?? { ...(r.barcode ? { barcode: r.barcode } : {}), ...(r.link ? { link: r.link } : {}), notes: [], photos: [], requests: 0, units: 0, asked: [] };
    if (r.link) g.link ??= r.link;
    if (r.freeText && !g.notes.includes(r.freeText)) g.notes.push(r.freeText);
    if (r.photoFile) g.photos.push(r.photoFile);
    g.requests++;
    g.units += r.quantity;
    g.asked.push({ ref: refOf(r), quantity: r.quantity, requestedAt: r.requestedAt });
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.units - a.units);
}

/** An offer elsewhere is worth showing when it is at least this much cheaper. */
export const CHEAPER_BY = 0.05;

/** The cheapest other distributor's current offer, when it is at least 5% under `unitCost`. */
export function cheaperElsewhere<O extends SupplierOffer>(offers: O[], distributorHandle: string, unitCost: string | null | undefined, today: string): O | null {
  if (!unitCost?.trim()) return null;
  const best = offerRows(offers.filter((o) => o.status === "active" && o.distributorHandle !== distributorHandle), today)[0]?.offer;
  return best && toMicros(best.unitCost.amount) * 100n <= toMicros(unitCost) * BigInt(Math.round(100 - CHEAPER_BY * 100)) ? best : null;
}

/** A dozen price as a price per unit, rounded up to a millionth so a budget is never passed by rounding. */
export const perUnit = (dozenPrice: string): string => fromMicros((toMicros(dozenPrice) + 11n) / 12n, 6);

/** What a line costs, in cents. A dozen price is used as it was typed. Null when the cost is unknown. */
export function planLineAmount(l: Pick<PlanLine, "approvedQty" | "unitCost" | "dozenPrice">): string | null {
  if (l.dozenPrice) return fromMicros((toMicros(l.dozenPrice) * BigInt(l.approvedQty)) / 12n, 2);
  return l.unitCost ? fromMicros(toMicros(l.unitCost) * BigInt(l.approvedQty), 2) : null;
}

/** The whole percent of an order's budget, or of its cost without one, that went to new items. Lines with no cost aren't counted. */
export function newItemPercent({ lines, budget }: Pick<OrderPlan, "lines" | "budget">): number {
  const sum = (list: PlanLine[]) => Number(toMicros(sumMoney(list.flatMap((l) => planLineAmount(l) ?? []))));
  const total = budget ? Number(toMicros(budget)) : sum(lines);
  return total > 0 ? Math.round((100 * sum(lines.filter((l) => l.newItem))) / total) : 0;
}

/** Units sold per calendar day. */
export type DailySales = Record<string, number>;

const dayBefore = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) - n * DAY_MS).toISOString().slice(0, 10);

/** Units sold in the `recentDays` and the 365 days that end with `through`, the last full day of sales read. */
export function salesTotals(daily: DailySales, through: string, recentDays: number): { recentUnits: number; yearUnits: number } {
  const recentFrom = dayBefore(through, recentDays - 1);
  const yearFrom = dayBefore(through, 364);
  let recentUnits = 0;
  let yearUnits = 0;
  for (const [day, units] of Object.entries(daily)) {
    if (day > through) continue;
    if (day >= recentFrom) recentUnits += units;
    if (day >= yearFrom) yearUnits += units;
  }
  return { recentUnits, yearUnits };
}
