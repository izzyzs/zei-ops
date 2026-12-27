import {
  MAX_PLAN_LINES, arrivedFor, canChangeStatus, cheaperElsewhere, cleanTyped, countsForOrdering, coveredRequests, isConfirmed, isTypedId, markReceived, newItemPercent, notInCatalog, offerRows, onOrder, planHandle, reopenReceived, salesTotals, todayIn, toMicros, typedItemId,
  type ArrivedUnits, type DailySales, type NotInCatalog, type OrderPlan, type PlanLine, type PlanStatus,
} from "@zei-ops/core";
import {
  arrivedSince, findVariantsByCode, listDistributors, listPlans, loadAllOffers, loadPlan, openRequests, orderableItems, patient, PlanChanged, receivedLinesFor, receivingLocation, savePlan, withLines,
  type AdminGraphql, type DistributorEntry, type OrderableItem, type PlanSummary, type StoredOffer, type StoredPlan, type StoredRequest,
} from "@zei-ops/adapter-shopify";
import { unpaidBills, type BillsView } from "./bills.server";
import type { BuyData, BuyItem, BuyRequest } from "./buildOrder";
import { ledgerLotHandlesByPrefix } from "./ledger.server";
import type { SalesCoverage } from "./salesHistory";
import { salesFor } from "./salesHistory.server";
import { receivingConfig } from "./zei.server";

/** Build order's server side. It writes only order plans and their lines (P4), through savePlan. */

export class OrderError extends Error {}

const DAY_MS = 86_400_000;

async function store(graphql: AdminGraphql) {
  const tz = ((await graphql(`#graphql
    query BuildOrderStore { shop { name ianaTimezone } }`)) as { shop: { name: string; ianaTimezone: string } }).shop;
  const dayOf = (at: string | Date) => todayIn(tz.ianaTimezone || "UTC", new Date(at));
  return { name: tz.name, dayOf, today: dayOf(new Date()) };
}

const buyable = (all: DistributorEntry[]) => all.filter((d) => !d.reserved);

/** A sent plan nobody closed is no longer followed after this many days, so one forgotten plan can't slow every order down. */
const FOLLOW_DAYS = 365;

/** The sent plans, the received ones that may have taken the same deliveries, and what arrived for them. `always` is a plan to follow whatever its age. */
async function deliveries(shop: string, graphql: AdminGraphql, plans: PlanSummary[], distributors: DistributorEntry[], always?: string): Promise<{ plans: OrderPlan[]; arrivals: ArrivedUnits[] }> {
  const sent = plans.filter((p) => p.status === "sent" && p.sentAt && (p.handle === always || Date.now() - Date.parse(p.sentAt) < FOLLOW_DAYS * DAY_MS));
  if (!sent.length) return { plans: [], arrivals: [] };
  const first = Math.min(...sent.map((p) => Date.parse(p.sentAt!)));
  const from = new Set(sent.map((p) => p.distributorHandle));
  // A plan sent a little earlier and since marked received took its share of the same invoices.
  const taken = plans.filter((p) => p.status === "received" && p.sentAt && from.has(p.distributorHandle) && Date.parse(p.sentAt) >= first - 60 * DAY_MS);
  const [full, arrivals] = await Promise.all([
    Promise.all([...sent, ...taken].map((p) => withLines(graphql, p))),
    arrivedSince(graphql, distributors.filter((d) => from.has(d.handle)), new Date(Math.min(first, ...taken.map((p) => Date.parse(p.sentAt!)))).toISOString(), { ledgerLotsByPrefix: (prefix) => ledgerLotHandlesByPrefix(shop, prefix) }),
  ]);
  return { plans: full, arrivals };
}

export interface OrdersPage {
  plans: (Pick<PlanSummary, "handle" | "status" | "plannedDate" | "sentAt"> & { distributor: string; lines: number; sentDay?: string })[];
  distributors: { handle: string; name: string }[];
  sales: SalesCoverage | null;
}

export async function loadOrders(shop: string, admin: AdminGraphql): Promise<OrdersPage> {
  const graphql = patient(admin);
  const distributors = buyable(await listDistributors(graphql));
  const [plans, sales, { dayOf }] = await Promise.all([listPlans(graphql, distributors, 200), salesFor(shop).coverage(), store(graphql)]);
  const names = new Map(distributors.map((d) => [d.handle, d.name]));
  return {
    plans: plans.map((p) => ({ handle: p.handle, status: p.status, plannedDate: p.plannedDate, ...(p.sentAt ? { sentAt: p.sentAt, sentDay: dayOf(p.sentAt) } : {}), distributor: names.get(p.distributorHandle) ?? "Unknown distributor", lines: p.lineIds.length })),
    distributors: distributors.map((d) => ({ handle: d.handle, name: d.name })),
    sales,
  };
}

export interface BuildOrderView extends BuyData {
  distributor: { handle: string; name: string; orderIntervalDays?: number };
  /** The handle this order is saved under. */
  handle: string;
  /** The saved draft, when one is open. */
  saved: { version: string; lines: PlanLine[]; daysToNextOrder: number; budget?: string; newItemShare?: number; notes?: string; plannedDate: string } | null;
  recentDays: number;
  today: string;
  sales: SalesCoverage | null;
  /** The distributor has offers, so a product known only by its Vendor is listed apart. */
  hasOffers: boolean;
  notInCatalog: NotInCatalog[];
  unconfirmed: { text: string; quantity: number; requestedAt: string }[];
  /** Pack sizes from earlier orders with this distributor, by product. */
  packs: Record<string, number>;
  /** What the store still owes on earlier deliveries, from every distributor. Null when it couldn't be read. */
  bills: BillsView | null;
  /** The new-item share of the last order placed with this distributor: what was set, and what was used. */
  lastNewItems: { set?: number; used: number; plannedDate: string } | null;
}

function buyItem(o: OrderableItem, sales: DailySales | undefined, ctx: { through: string; recentDays: number; today: string; distributor: string; names: Map<string, string>; offers: StoredOffer[]; hasOffers: boolean; lastPack?: number; bought: boolean }): BuyItem {
  const { offers, today } = ctx;
  const own = offerRows(offers.filter((x) => x.distributorHandle === ctx.distributor && x.status === "active"), today)[0];
  const cost = own?.offer.unitCost.amount ?? (o.costPerItem && toMicros(o.costPerItem) > 0n ? o.costPerItem : null);
  const cheaper = cheaperElsewhere(offers, ctx.distributor, cost, today);
  const { color: _c, size: _s, ...rest } = o;
  return {
    ...rest,
    ...salesTotals(sales ?? {}, ctx.through, ctx.recentDays),
    ...(own
      ? {
          offer: {
            ref: own.offer.id,
            unitCost: own.offer.unitCost.amount,
            priceDate: own.offer.priceDate,
            old: own.oldPrice,
            ...(own.offer.vendorItemId ? { vendorItemId: own.offer.vendorItemId } : {}),
            ...(own.offer.moq ? { moq: own.offer.moq } : {}),
          },
        }
      : {}),
    packSize: own?.offer.packSize ?? ctx.lastPack ?? 1,
    ...(own?.offer.packSize || ctx.lastPack ? {} : { packUnknown: true }),
    vendorOnly: ctx.hasOffers && !own && !ctx.bought,
    ...(cheaper ? { cheaper: { name: ctx.names.get(cheaper.distributorHandle) ?? cheaper.distributorHandle, unitCost: cheaper.unitCost.amount } } : {}),
  };
}

/** The longest an order waits for the unpaid bills, which are only for information. */
const BILLS_WAIT_MS = 10_000;

function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`Not read within ${ms / 1000} seconds`)), ms)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const cleanDays = (n: number, fallback: number, max: number) => (Number.isInteger(n) && n >= 1 && n <= max ? n : fallback);

export async function loadBuildOrder(shop: string, admin: AdminGraphql, ask: { distributor: string; plan: string; recentDays: number }): Promise<BuildOrderView> {
  const graphql = patient(admin);
  const distributors = await listDistributors(graphql);
  const saved = ask.plan ? await loadPlan(graphql, ask.plan, distributors) : null;
  if (ask.plan && !saved) throw new OrderError("That order no longer exists.");
  if (saved && saved.status !== "draft") throw new OrderError("Only a draft can be changed. Open the order and set it back to draft first.");
  const distributor = buyable(distributors).find((d) => d.handle === (saved?.distributorHandle ?? ask.distributor));
  if (!distributor) throw new OrderError("Pick a distributor.");
  const recentDays = cleanDays(ask.recentDays, saved?.recentDays ?? 60, 365);

  const sales = salesFor(shop);
  const [{ today, dayOf }, location, offers, requests, plans, coverage, vendorSales] = await Promise.all([
    store(graphql),
    receivingLocation(graphql, receivingConfig.location()),
    loadAllOffers(graphql, distributors),
    openRequests(graphql),
    listPlans(graphql, distributors),
    sales.coverage(),
    sales.forVendor(distributor.name),
  ]);

  // Only for information, so an order can still be built when it can't be read.
  const owed = inTime(unpaidBills(shop, graphql, distributors, today), BILLS_WAIT_MS).catch((e) => {
    console.error("Unpaid bills not read", e);
    return null;
  });

  // Customer requests a plan doesn't cover yet, and units on their way.
  const wanted = requests.filter((r) => countsForOrdering(r) && r.itemId);
  // Those for products the store doesn't carry can be on a line typed by the buyer.
  const counted = requests.filter(countsForOrdering);
  const open = new Map(counted.map((r) => [r.id, { quantity: r.quantity, requestedAt: r.requestedAt }]));
  const mine = plans.filter((p) => p.distributorHandle === distributor.handle && p.handle !== saved?.handle);
  const offered = new Set(offers.filter((o) => o.distributorHandle === distributor.handle && o.status === "active").map((o) => o.itemId));
  const requestedHere = await sales.withVendor([...new Set(wanted.map((r) => r.itemId!))], distributor.name);
  const inOrder = new Set(saved?.lines.map((l) => l.itemId).filter((id) => !isTypedId(id)));
  const [{ plans: live, arrivals }, receivedLines, recentOrders] = await Promise.all([
    deliveries(shop, graphql, plans, distributors),
    receivedLinesFor(graphql, counted.map((r) => r.id)),
    // About a year of orders placed with this distributor.
    Promise.all(mine.filter((p) => p.status === "sent" || p.status === "received").sort((a, b) => b.plannedDate.localeCompare(a.plannedDate)).slice(0, 26).map((p) => withLines(graphql, p))),
  ]);
  const bills = await owed;
  const now = new Date();
  const covered = coveredRequests(live, receivedLines, arrivals, open, now);
  // For every product: one from another Vendor can be added by hand.
  const byItem: Record<string, BuyRequest[]> = {};
  for (const r of wanted) if (!covered.has(r.id)) (byItem[r.itemId!] ??= []).push({ ref: r.id, quantity: r.quantity, requestedAt: r.requestedAt });

  // Which products to list.
  const offersOf = new Map<string, StoredOffer[]>();
  for (const o of offers) offersOf.set(o.itemId, [...(offersOf.get(o.itemId) ?? []), o]);
  const lastPack = new Map<string, number>();
  const bought = new Set<string>();
  for (const p of [...recentOrders].reverse()) {
    for (const l of p.lines) {
      if (l.packSize) lastPack.set(l.itemId, l.packSize);
      if (l.approvedQty > 0) bought.add(l.itemId);
    }
  }
  const offeredSales = await sales.forItems([...offered]);
  const listed = new Set([...vendorSales.keys(), ...offeredSales.keys(), ...Object.keys(byItem).filter((id) => offered.has(id) || requestedHere.has(id)), ...inOrder]);
  const savedSales = await sales.forItems([...listed].filter((id) => !vendorSales.has(id) && !offeredSales.has(id)));
  // An archived product isn't suggested, unless a customer asked for it or it is already on this order.
  const found = (await orderableItems(graphql, location.id, [...listed])).filter((o) => !o.inactive || byItem[o.itemId] || inOrder.has(o.itemId));

  const names = new Map(distributors.map((d) => [d.handle, d.name]));
  const last = recentOrders.find((p) => p.lines.some((l) => l.approvedQty > 0));
  const through = coverage?.throughDay ?? today;
  const unconfirmed = requests.filter((r) => !isConfirmed(r));
  return {
    distributor: { handle: distributor.handle, name: distributor.name, ...(distributor.orderIntervalDays ? { orderIntervalDays: distributor.orderIntervalDays } : {}) },
    ...(distributor.orderMinimum ? { orderMinimum: distributor.orderMinimum } : {}),
    ...(distributor.daysToPay !== undefined ? { daysToPay: distributor.daysToPay } : {}),
    ...(distributor.noPaybackTarget ? { noPaybackTarget: true } : {}),
    handle: saved?.handle ?? nextHandle(plans, distributor.handle, today),
    saved: saved && { version: saved.version, lines: saved.lines, daysToNextOrder: saved.daysToNextOrder, plannedDate: saved.plannedDate, ...(saved.budget ? { budget: saved.budget } : {}), ...(saved.newItemShare !== undefined ? { newItemShare: saved.newItemShare } : {}), ...(saved.notes ? { notes: saved.notes } : {}) },
    recentDays,
    today,
    sales: coverage,
    hasOffers: offered.size > 0,
    items: found.map((o) =>
      buyItem(o, vendorSales.get(o.itemId) ?? offeredSales.get(o.itemId) ?? savedSales.get(o.itemId), {
        through, recentDays, today, names, distributor: distributor.handle, offers: offersOf.get(o.itemId) ?? [], hasOffers: offered.size > 0, lastPack: lastPack.get(o.itemId), bought: bought.has(o.itemId),
      }),
    ),
    onOrder: Object.fromEntries([...onOrder(live, arrivals, open, now)].map(([id, o]) => [id, { ...o, orders: o.orders.map((x) => ({ ...x, sentAt: dayOf(x.sentAt) })) }])),
    requests: byItem,
    notInCatalog: notInCatalog(requests.filter((r) => !covered.has(r.id)), (r) => r.id),
    unconfirmed: unconfirmed.map((r) => ({ text: r.freeText ?? "", quantity: r.quantity, requestedAt: r.requestedAt ? dayOf(r.requestedAt) : "" })),
    packs: Object.fromEntries(lastPack),
    bills,
    lastNewItems: last && (last.newItemShare !== undefined || last.lines.some((l) => l.newItem)) ? { ...(last.newItemShare !== undefined ? { set: last.newItemShare } : {}), used: newItemPercent(last), plannedDate: last.plannedDate } : null,
  };
}

function nextHandle(plans: Pick<PlanSummary, "handle">[], distributor: string, date: string): string {
  const taken = new Set(plans.map((p) => p.handle));
  let n = 1;
  while (taken.has(planHandle(distributor, date, n))) n++;
  return planHandle(distributor, date, n);
}

/** One more product for the order, by scanned code or picked id, from any Vendor. */
export async function lookUpItems(shop: string, admin: AdminGraphql, ask: { distributor: string; code?: string; itemIds?: string[]; recentDays: number }): Promise<BuyItem[]> {
  const graphql = patient(admin);
  const ids = ask.itemIds ? ask.itemIds.slice(0, MAX_PLAN_LINES) : (await findVariantsByCode(graphql, ask.code ?? "")).map((v) => v.itemId);
  if (!ids.length || ids.some((id) => !/^\d+$/.test(id))) return [];
  const sales = salesFor(shop);
  const [{ today }, location, distributors, coverage, sold] = await Promise.all([store(graphql), receivingLocation(graphql, receivingConfig.location()), listDistributors(graphql), sales.coverage(), sales.forItems(ids)]);
  const [found, offers] = await Promise.all([orderableItems(graphql, location.id, ids), loadAllOffers(graphql, distributors)]);
  const names = new Map(distributors.map((d) => [d.handle, d.name]));
  return found.map((o) =>
    // Someone is adding it on purpose, so it isn't held back as "Vendor only".
    buyItem(o, sold.get(o.itemId), { through: coverage?.throughDay ?? today, recentDays: cleanDays(ask.recentDays, 60, 365), today, names, distributor: ask.distributor, offers: offers.filter((x) => x.itemId === o.itemId), hasOffers: false, bought: true }),
  );
}

export interface SaveOrder {
  handle: string;
  version: string | null;
  distributor: string;
  plannedDate: string;
  days: number;
  recentDays: number;
  budget: string;
  newItemShare?: number;
  notes: string;
  lines: PlanLine[];
}

const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1_000_000;
const price = (v: unknown) => v === undefined || (typeof v === "string" && /^\d{1,7}\.\d{2}$/.test(v));
const gid = (v: unknown) => typeof v === "string" && /^gid:\/\/shopify\/Metaobject\/\d+$/.test(v);

function checkLine(l: PlanLine): PlanLine {
  const typed = l.typed && typeof l.typed.name === "string" ? cleanTyped({ name: l.typed.name, itemNumber: String(l.typed.itemNumber ?? "") }) : null;
  const ok =
    (typed ? l.itemId === typedItemId(typed) : /^\d+$/.test(String(l.itemId))) && whole(l.suggestedQty) && whole(l.approvedQty) && price(l.unitCost) && price(l.dozenPrice) &&
    (l.packSize === undefined || (whole(l.packSize) && l.packSize > 0)) && (l.shelfCount === undefined || whole(l.shelfCount)) &&
    (l.offerRef === undefined || gid(l.offerRef)) && Array.isArray(l.requestRefs) && l.requestRefs.every(gid);
  if (!ok) throw new OrderError(`The line for product ${l.itemId} has a value that can't be saved.`);
  const { itemId, suggestedQty, approvedQty, unitCost, dozenPrice, packSize, shelfCount, offerRef, requestRefs } = l;
  return {
    itemId: String(itemId), ...(typed ? { typed } : {}), ...(l.newItem ? { newItem: true } : {}), suggestedQty, approvedQty, belowMoq: !!l.belowMoq, requestRefs,
    ...(offerRef ? { offerRef } : {}), ...(unitCost ? { unitCost } : {}), ...(dozenPrice ? { dozenPrice } : {}), ...(packSize ? { packSize } : {}),
    ...(l.mustHave ? { mustHave: true } : {}), ...(shelfCount !== undefined ? { shelfCount } : {}),
  };
}

/** Saves the draft and returns its handle and new version. */
export async function saveDraft(admin: AdminGraphql, s: SaveOrder): Promise<{ handle: string; version: string }> {
  const graphql = patient(admin);
  const distributors = buyable(await listDistributors(graphql));
  const distributor = distributors.find((d) => d.handle === s.distributor);
  if (!distributor) throw new OrderError("Pick a distributor.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s.plannedDate) || !s.handle.startsWith(`plan-${distributor.handle}-${s.plannedDate}-`)) throw new OrderError("Reload the page and try again.");
  if (!whole(s.days) || !whole(s.recentDays) || s.recentDays < 1) throw new OrderError("Days must be whole numbers.");
  if (s.budget.trim() && !/^\d{1,7}(\.\d{1,2})?$/.test(s.budget.trim())) throw new OrderError("Type the budget like 500 or 500.00.");
  if (s.newItemShare !== undefined && (!whole(s.newItemShare) || s.newItemShare > 100)) throw new OrderError("The share for new items is a whole percent from 0 to 100.");
  if (!Array.isArray(s.lines)) throw new OrderError("Reload the page and try again.");
  if (s.newItemShare === undefined && s.lines.some((l) => l.newItem)) throw new OrderError("Set the share for new items first.");
  const plan = (handle: string): OrderPlan => ({
    handle,
    distributorHandle: distributor.handle,
    status: "draft",
    plannedDate: s.plannedDate,
    daysToNextOrder: s.days,
    recentDays: s.recentDays,
    ...(s.budget.trim() ? { budget: s.budget.trim() } : {}),
    ...(s.newItemShare !== undefined ? { newItemShare: s.newItemShare } : {}),
    ...(sentAt ? { sentAt } : {}),
    ...(s.notes.trim() ? { notes: s.notes.trim().slice(0, 5000) } : {}),
    lines: s.lines.map(checkLine),
  });
  let sentAt: string | undefined;
  if (s.version) {
    const current = await loadPlan(graphql, s.handle, distributors);
    if (current && current.status !== "draft") throw new OrderError("This order was sent or closed since you opened it, so it can't be changed here. Open it from the list of orders.");
    sentAt = current?.sentAt;
  }
  const start = Number(s.handle.slice(s.handle.lastIndexOf("-") + 1));
  if (!Number.isInteger(start) || start < 1) throw new OrderError("Reload the page and try again.");
  for (let n = start; ; n++) {
    try {
      const { handle, version } = await savePlan(graphql, plan(planHandle(distributor.handle, s.plannedDate, n)), distributor, s.version);
      return { handle, version };
    } catch (e) {
      // Someone else started an order with this distributor today and took the number: try the next one.
      // An earlier save of this very order is found on the way, so a repeat makes no second one.
      if (!(e instanceof PlanChanged) || s.version || n > start + 50) throw e;
    }
  }
}

export interface PurchaseOrder {
  handle: string;
  version: string;
  status: PlanStatus;
  plannedDate: string;
  /** When it was sent, or for a draft, when it was sent before. */
  sentDay?: string;
  notes?: string;
  storeName: string;
  distributor: string;
  today: string;
  lines: { itemId: string; itemNumber: string; title: string; color: string; size: string; quantity: number; unitCost?: string; dozenPrice?: string; arrived: number | null }[];
}

/** A saved order as a purchase order: only the lines with a quantity. */
export async function loadPurchaseOrder(shop: string, admin: AdminGraphql, handle: string): Promise<PurchaseOrder> {
  const graphql = patient(admin);
  const distributors = await listDistributors(graphql);
  const plan = await loadPlan(graphql, handle, distributors);
  if (!plan) throw new OrderError("That order no longer exists.");
  const ordered = plan.lines.filter((l) => l.approvedQty > 0);
  const [{ name, today, dayOf }, location, offers, arrived] = await Promise.all([
    store(graphql),
    receivingLocation(graphql, receivingConfig.location()),
    loadAllOffers(graphql, distributors),
    arrivedOn(shop, graphql, plan, distributors),
  ]);
  const items = new Map((await orderableItems(graphql, location.id, ordered.flatMap((l) => (l.typed ? [] : [l.itemId])))).map((i) => [i.itemId, i]));
  // The number on the offer the line was priced from, else on the distributor's current offer.
  const theirs = offers.filter((o) => o.distributorHandle === plan.distributorHandle && o.vendorItemId);
  const numberFor = (l: PlanLine) => (theirs.find((o) => o.id === l.offerRef && o.status === "active") ?? offerRows(theirs.filter((o) => o.itemId === l.itemId), today)[0]?.offer)?.vendorItemId;
  return {
    handle,
    version: plan.version,
    status: plan.status,
    plannedDate: plan.plannedDate,
    ...(plan.sentAt ? { sentDay: dayOf(plan.sentAt) } : {}),
    ...(plan.notes ? { notes: plan.notes } : {}),
    storeName: name,
    distributor: distributors.find((d) => d.handle === plan.distributorHandle)?.name ?? "Unknown distributor",
    today,
    lines: ordered
      .map((l) => {
        const i = items.get(l.itemId);
        return {
          itemId: l.itemId,
          itemNumber: l.typed ? (l.typed.itemNumber ?? "") : numberFor(l) ?? i?.sku ?? i?.barcode ?? "",
          title: l.typed?.name ?? i?.title ?? `Product ${l.itemId} (deleted)`,
          color: i?.color ?? "",
          size: i?.size ?? "",
          quantity: l.approvedQty,
          ...(l.unitCost ? { unitCost: l.unitCost } : {}),
          ...(l.dozenPrice ? { dozenPrice: l.dozenPrice } : {}),
          // Nothing says how many of a typed product came.
          arrived: l.typed ? null : (arrived?.get(l.itemId) ?? null),
        };
      })
      .sort((a, b) => a.title.localeCompare(b.title)),
  };
}

async function arrivedOn(shop: string, graphql: AdminGraphql, plan: StoredPlan, distributors: DistributorEntry[]): Promise<Map<string, number> | null> {
  if (plan.status === "received") return new Map(plan.lines.flatMap((l) => (l.receivedQty !== undefined ? [[l.itemId, l.receivedQty] as const] : [])));
  if (plan.status !== "sent") return null;
  const { plans, arrivals } = await deliveries(shop, graphql, await listPlans(graphql, distributors), distributors, plan.handle);
  return arrivedFor(plan, plans, arrivals);
}

/**
 * Moves a saved order to another status. `version` is the one the page
 * showed. An order set back to draft remembers when it was sent, and
 * `keepSentDate` puts that date back, so invoices opened since still count.
 */
export async function changeStatus(shop: string, admin: AdminGraphql, ask: { handle: string; version: string; to: PlanStatus; keepSentDate?: boolean }): Promise<void> {
  const graphql = patient(admin);
  const distributors = await listDistributors(graphql);
  const plan = await loadPlan(graphql, ask.handle, distributors);
  if (!plan) throw new OrderError("That order no longer exists.");
  if (plan.status === ask.to) return; // a repeated tap
  if (plan.version !== ask.version) throw new PlanChanged();
  if (!canChangeStatus(plan.status, ask.to)) throw new OrderError(`An order that is ${plan.status} can't be marked ${ask.to}.`);
  if (ask.to === "sent" && plan.status === "draft" && !plan.lines.some((l) => l.approvedQty > 0)) throw new OrderError("Nothing on this order has a quantity yet.");
  const distributor = distributors.find((d) => d.handle === plan.distributorHandle);
  if (!distributor) throw new OrderError("This order's distributor no longer exists.");
  let next: OrderPlan;
  if (ask.to === "received") {
    const { plans, arrivals } = await deliveries(shop, graphql, await listPlans(graphql, distributors), distributors, plan.handle);
    next = markReceived(plan, plans, arrivals);
  } else if (plan.status === "received") next = reopenReceived(plan);
  else next = { ...plan, status: ask.to, ...(ask.to === "sent" && !(ask.keepSentDate && plan.sentAt) ? { sentAt: new Date().toISOString() } : {}) };
  await savePlan(graphql, next, distributor, plan.version);
}
