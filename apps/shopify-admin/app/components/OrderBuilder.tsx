import { memo, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { addDays, cleanTyped, isTypedId, typedItemId, TYPED_LIMITS } from "@zei-ops/core";
import { buildOrder, editsFromPlan, isNewItem, isPrice, knownCost, planLines, recalculate, typedLines, withTyped, type BuyData, type BuyItem, type BuyInputs, type BuyRequest, type Edit, type Edits, type Order, type Row, type Section, type TypedLine } from "../buildOrder";
import type { BuildOrderView, SaveOrder } from "../buildOrder.server";

/**
 * The Build order list: what to buy from one distributor. Works with a
 * finger on a tablet as well as with a mouse and a barcode scanner. Every
 * change shows at once; nothing is saved until Save, and unsaved changes are
 * kept on the device so a closed tab doesn't lose them.
 */

export interface OrderBuilderProps {
  view: BuildOrderView;
  busy: boolean;
  /** The handle and version once this page has saved. */
  saved: { handle: string; version: string } | null;
  error: string | null;
  onSave(order: SaveOrder): void;
  onWindow(recentDays: number): void;
  onOpenOrder(handle: string): void;
  /** Finds products by a scanned or typed code, or by their ids. */
  lookUp(ask: { code?: string; itemIds?: string[] }): Promise<BuyItem[]>;
  /** Shopify's product picker; null when closed without a pick. */
  pick(): Promise<string | null>;
}

const money = (v: string | null | undefined) => (v ? `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "–");
const day = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" }) : "no date");
const cover = (d: number | null) => (d === null ? "no sales" : d >= 365 ? "over a year" : `${Math.round(d)} day${Math.round(d) === 1 ? "" : "s"}`);
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

const CSS = `
.bo { font-size: 14px; color: #303030; }
.bo input, .bo button, .bo textarea { font: inherit; }
.bo input[type=text] { border: 1px solid #8a8a8a; border-radius: 8px; padding: 8px 10px; font-size: 16px; min-width: 0; box-sizing: border-box; background: #fff; }
.bo input.bad { border-color: #c00; background: #fff4f4; }
.bo button { border: 1px solid #c9c9c9; border-radius: 8px; background: #fff; padding: 8px 12px; min-height: 40px; cursor: pointer; }
.bo button:disabled { opacity: .5; cursor: default; }
.bo button.main { background: #303030; color: #fff; border-color: #303030; }
.bo button.link { border: 0; background: none; padding: 4px 0; min-height: 32px; color: #005bd3; }
.bo .small { font-size: 12px; color: #616161; }
.bo .inputs { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; }
.bo .inputs label { display: grid; gap: 4px; font-size: 13px; }
.bo .inputs input { width: 110px; }
.bo .bar { position: sticky; top: 0; z-index: 2; background: #fff; border: 1px solid #ddd; border-radius: 10px; padding: 10px 14px; margin: 12px 0; display: flex; flex-wrap: wrap; gap: 6px 20px; align-items: center; box-shadow: 0 1px 4px rgba(0,0,0,.08); }
.bo .bar b { font-size: 18px; }
.bo .bar .end { margin-left: auto; display: flex; gap: 8px; }
.bo .scan { display: flex; gap: 8px; margin: 12px 0; }
.bo .scan input { flex: 1; }
.bo .row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 4px 16px; padding: 12px 0; border-bottom: 1px solid #eee; align-items: center; }
.bo .row.hit { background: #fff8db; }
.bo .name { font-weight: 600; overflow-wrap: anywhere; }
.bo .qty { display: flex; gap: 4px; align-items: center; }
.bo .qty input { width: 68px; text-align: center; font-weight: 600; }
.bo .qty button { width: 40px; padding: 0; font-size: 18px; }
.bo .amount { min-width: 84px; text-align: right; font-variant-numeric: tabular-nums; }
.bo .flags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.bo .flag { font-size: 12px; border-radius: 6px; padding: 1px 7px; background: #f1f1f1; }
.bo .flag.warn { background: #ffeed1; color: #5e4200; }
.bo .flag.info { background: #e0f0ff; color: #00527c; }
.bo .more { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 12px; align-items: end; background: #fafafa; border-radius: 8px; padding: 10px; }
.bo .more label { display: grid; gap: 4px; font-size: 12px; }
.bo .more input[type=text] { width: 92px; }
.bo .more label.check { display: flex; align-items: center; gap: 6px; min-height: 40px; font-size: 14px; }
.bo .more input[type=checkbox] { width: 20px; height: 20px; }
.bo .panel { border: 1px solid #ddd; border-radius: 10px; padding: 12px 14px; margin-top: 12px; }
.bo .panel .inputs { margin: 8px 0; }
.bo .panel .wide input { width: 260px; max-width: 100%; }
.bo .ask { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; padding: 8px 0; border-top: 1px solid #eee; }
.bo .ask > div { flex: 1; min-width: 200px; overflow-wrap: anywhere; }
.bo section { margin-top: 20px; }
.bo h3 { font-size: 16px; margin: 0; display: inline; }
.bo summary { cursor: pointer; padding: 8px 0; }
.bo .note { background: #fff8db; border: 1px solid #ecd98c; border-radius: 8px; padding: 8px 12px; margin: 8px 0; }
.bo .note.bad { background: #fff0f0; border-color: #e6a5a5; }
@media (max-width: 600px) {
  .bo .row { grid-template-columns: minmax(0, 1fr) auto; }
  .bo .row .info { grid-column: 1 / -1; }
  .bo .bar .end { margin-left: 0; width: 100%; }
  .bo .bar .end button { flex: 1; }
}`;

/** A box for a whole number. Empty means "not set". */
function NumberBox({ value, onChange, label, min = 0, max = 999_999, placeholder, empty, clearBad }: { /** Text that isn't a fitting number clears the value, instead of leaving what its first digits said. */ clearBad?: boolean; value: number | undefined; /** What an empty box is reported as by the caller. */ empty?: number; onChange(v: number | undefined): void; label: string; min?: number; max?: number; placeholder?: string }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  const [typing, setTyping] = useState(false);
  // What this box last reported. A value from anywhere else (the + button, on a
  // tablet that leaves the box focused) shows at once, even while typing.
  const told = useRef(value);
  useEffect(() => {
    if (!typing || value !== told.current) setText(value === undefined ? "" : String(value));
    told.current = value;
  }, [value, typing]);
  const ok = text.trim() === "" || (/^\d{1,6}$/.test(text.trim()) && Number(text) >= min && Number(text) <= max);
  return (
    <input
      type="text"
      inputMode="numeric"
      aria-label={label}
      placeholder={placeholder}
      className={ok ? "" : "bad"}
      value={text}
      onFocus={(e) => {
        setTyping(true);
        e.currentTarget.select();
      }}
      onBlur={() => setTyping(false)}
      onChange={(e) => {
        const t = e.target.value;
        setText(t);
        const n = t.trim() === "" ? undefined : /^\d{1,6}$/.test(t.trim()) && Number(t) >= min && Number(t) <= max ? Number(t) : clearBad ? undefined : null;
        if (n === null) return;
        told.current = n ?? empty;
        onChange(n);
      }}
    />
  );
}

const Flag = ({ kind, children }: { kind?: "warn" | "info"; children: ReactNode }) => <span className={`flag ${kind ?? ""}`}>{children}</span>;

type Change = (itemId: string, change: Partial<Edit>) => void;

const ItemRow = memo(function ItemRow({ row, section, hit, recentDays, onChange, onRemove }: { row: Row; section: Section; hit: boolean; recentDays: number; onChange: Change; onRemove(itemId: string): void }) {
  const { item, edit, line } = row;
  const [open, setOpen] = useState(false);
  const id = item.itemId;
  const set = (change: Partial<Edit>) => onChange(id, change);
  const ordering = section === "order";
  const step = line.packSize;
  const known = knownCost(item);
  const requested = row.requests.reduce((n, r) => n + r.quantity, 0);
  return (
    <div className={`row ${hit ? "hit" : ""}`} id={`item-${id}`}>
      <div className="info">
        <div className="name">{item.title}</div>
        <div className="small">
          {[item.typed ? "Not in Shopify yet" : null, item.typed?.itemNumber ? `Item ${item.typed.itemNumber}` : null, item.offer?.vendorItemId ? `Item ${item.offer.vendorItemId}` : null, item.barcode ?? item.sku].filter(Boolean).join(" · ")}
        </div>
        {item.typed ? null : <div className="small">
          {edit.shelf !== undefined ? `${edit.shelf} counted on the shelf` : item.onHand === null ? "Stock not tracked" : `${item.onHand} on hand`}
          {row.onOrder ? ` · ${row.onOrder.units} on order since ${day(row.onOrder.orders[0]!.sentAt)}` : ""} · sold {item.recentUnits} in {recentDays} days, {item.yearUnits} in 12 months
          {line.approved ? ` · lasts ${cover(row.coverAfter)} with this order` : row.coverNow !== null ? ` · lasts ${cover(row.coverNow)}` : ""}
        </div>}
        <div className="flags">
          {requested ? <Flag kind="info">{count(requested, "unit")} asked for by customers</Flag> : null}
          {ordering && row.kind === "new" ? <Flag kind="info">New item</Flag> : null}
          {ordering && row.kind === "bring_back" ? <Flag kind="info">Bring back</Flag> : null}
          {item.typed && row.onOrder ? <Flag kind="warn">{row.onOrder.units} already on order since {day(row.onOrder.orders[0]!.sentAt)}</Flag> : null}
          {edit.fresh ? <Flag kind="info">Needed now, wasn't when this was saved: {line.needed}</Flag> : null}
          {ordering && !edit.fresh && row.kind !== "new" && line.approved !== line.needed ? <Flag>Needs {line.needed}</Flag> : null}
          {line.belowMoq ? <Flag kind="warn">Below MOQ ({item.offer?.moq})</Flag> : null}
          {line.approved > 0 && line.approved % step ? <Flag kind="warn">Not a full pack of {step}</Flag> : null}
          {!row.cost ? <Flag kind="warn">No cost: not in the total</Flag> : null}
          {edit.was ? <Flag kind="warn">Their price was {money(edit.was)} when this was saved</Flag> : null}
          {item.inactive ? <Flag kind="warn">{item.inactive === "archived" ? "Archived in Shopify" : "Draft in Shopify"}</Flag> : null}
          {item.cheaper ? <Flag kind="warn">{money(item.cheaper.unitCost)} at {item.cheaper.name}</Flag> : null}
          {item.offer?.old && !edit.cost ? <Flag kind="warn">Price from {day(item.offer.priceDate)}, over 90 days old</Flag> : null}
          {line.negativeStock ? <Flag kind="warn">Shopify shows {item.onHand}; counted as 0</Flag> : null}
          {line.unknownStock ? <Flag kind="warn">Stock not tracked; counted as 0</Flag> : null}
          {edit.must ? <Flag kind="info">Must-have</Flag> : null}
          {ordering && item.vendorOnly ? <Flag kind="warn">Check they sell it</Flag> : null}
        </div>
        <button type="button" className="link" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? "Hide details" : item.typed ? "Price, pack, remove" : "Price, pack, shelf count"}
        </button>
      </div>
      {ordering ? (
        <div className="qty">
          <button type="button" aria-label={`Less ${item.title}`} disabled={!line.approved} onClick={() => set({ qty: Math.max(0, line.approved - (line.approved % step || step)) })}>
            −
          </button>
          <NumberBox label={`Quantity of ${item.title}`} value={line.approved} empty={0} onChange={(qty) => set({ qty: qty ?? 0 })} />
          <button type="button" aria-label={`More ${item.title}`} onClick={() => set({ qty: line.approved + (step - (line.approved % step)) })}>
            +
          </button>
        </div>
      ) : (
        <button type="button" onClick={() => set({ qty: Math.max(line.needed, step) })}>
          Add {Math.max(line.needed, step)}
        </button>
      )}
      <div className="amount">
        <div>{ordering ? money(row.amount) : null}</div>
        <div className="small">{row.cost ? `${money(row.cost)} each` : ""}</div>
      </div>
      {open ? (
        <div className="more">
          <label>
            {edit.perDozen ? "Price per dozen" : "Price per unit"}
            <input
              type="text"
              inputMode="decimal"
              className={edit.cost && !isPrice(edit.cost) ? "bad" : ""}
              value={edit.cost ?? ""}
              placeholder={known ? (edit.perDozen ? (Number(known) * 12).toFixed(2) : Number(known).toFixed(2)) : "none"}
              onChange={(e) => set({ cost: e.target.value || undefined })}
            />
          </label>
          <label className="check">
            <input type="checkbox" checked={!!edit.perDozen} onChange={(e) => set({ perDozen: e.target.checked || undefined })} /> Per dozen
          </label>
          <label>
            Pack size
            <NumberBox label={`Pack size of ${item.title}`} min={1} value={edit.pack} placeholder={String(item.packSize)} onChange={(pack) => set({ pack })} />
          </label>
          {item.typed ? null : <label>
            Counted on shelf
            <NumberBox label={`Shelf count of ${item.title}`} value={edit.shelf} placeholder={item.onHand === null ? "" : String(item.onHand)} onChange={(shelf) => set({ shelf })} />
          </label>}
          {item.typed ? null : <label className="check">
            <input type="checkbox" checked={!!edit.must} onChange={(e) => set({ must: e.target.checked || undefined })} /> Must-have
          </label>}
          {edit.qty !== undefined ? (
            <button type="button" onClick={() => onRemove(id)}>
              {item.typed ? "Remove from this order" : "Undo my quantity"}
            </button>
          ) : null}
          {item.typed ? <span className="small">Create it with Quick add when it arrives.</span> : <span className="small">
            Sells for {money(item.price)}. The shelf count is only for this order; it doesn't change Shopify's stock. <s-link href={`/app/costs?item=${id}`}>See costs and lots</s-link>
          </span>}
        </div>
      ) : null}
    </div>
  );
});

/** Unsaved work kept on this device, by order. */
function useStash(key: string) {
  const read = (): { edits: Edits; inputs: BuyInputs; notes: string; added: string[]; typed?: TypedLine[] } | null => {
    try {
      const t = window.localStorage.getItem(key);
      return t ? JSON.parse(t) : null;
    } catch {
      return null;
    }
  };
  const write = (v: object | null) => {
    try {
      if (v) window.localStorage.setItem(key, JSON.stringify(v));
      else window.localStorage.removeItem(key);
    } catch {
      /* storage blocked or full: the page still works */
    }
  };
  return { read, write };
}

export function OrderBuilder({ view, busy, saved, error, onSave, onWindow, onOpenOrder, lookUp, pick }: OrderBuilderProps) {
  // Products the buyer added, and what was read about them for the current sales window.
  const [addedIds, setAddedIds] = useState<string[]>([]);
  const [read, setRead] = useState<{ days: number; items: BuyItem[] }>({ days: view.recentDays, items: [] });
  const [readFailed, setReadFailed] = useState(false);
  const start = useMemo((): { edits: Edits; inputs: BuyInputs; notes: string; typed: TypedLine[] } => {
    const inputs: BuyInputs = { days: view.saved?.daysToNextOrder ?? view.distributor.orderIntervalDays ?? 14, recentDays: view.recentDays, budget: view.saved?.budget ?? "", ...(view.saved?.newItemShare !== undefined ? { newShare: view.saved.newItemShare } : {}) };
    const typed = view.saved ? typedLines(view.saved.lines, view.notInCatalog.flatMap((n) => n.asked)) : [];
    return { inputs, typed, notes: view.saved?.notes ?? "", edits: view.saved ? editsFromPlan(withTyped<BuyData>(view, typed), view.saved.lines, inputs) : {} };
    // Only what the page opened with; a change of the sales window keeps the buyer's work.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [typed, setTyped] = useState(start.typed);
  const data: BuyData = useMemo(() => {
    // A request closed or ordered elsewhere since the line was typed no longer counts.
    const asked = new Set(view.notInCatalog.flatMap((n) => n.asked.map((a) => a.ref)));
    const now = typed.map((t) => ({ ...t, requests: t.requests.filter((r) => asked.has(r.ref)) }));
    const have = new Set(view.items.map((i) => i.itemId));
    return withTyped<BuyData>({ items: [...view.items, ...read.items.filter((i) => !have.has(i.itemId)).map((i) => (i.packUnknown && view.packs[i.itemId] ? { ...i, packSize: view.packs[i.itemId]! } : i))], onOrder: view.onOrder, requests: view.requests, ...(view.orderMinimum ? { orderMinimum: view.orderMinimum } : {}), ...(view.daysToPay !== undefined ? { daysToPay: view.daysToPay } : {}), ...(view.noPaybackTarget ? { noPaybackTarget: true } : {}) }, now);
  }, [view, read, typed]);
  const [edits, setEdits] = useState(start.edits);
  const [days, setDays] = useState<number>(start.inputs.days);
  const [budget, setBudget] = useState(start.inputs.budget);
  const [newShare, setNewShare] = useState(start.inputs.newShare);
  const [notes, setNotes] = useState(start.notes);
  const [dirty, setDirty] = useState(false);
  const [restored, setRestored] = useState(false);
  const [version, setVersion] = useState(view.saved?.version ?? null);
  const [handle, setHandle] = useState(view.handle);
  // One stash per saved draft, and one per distributor for an order not saved yet.
  const stash = useStash(`build-order:${version ? `${handle}:${version}` : view.distributor.handle}`);
  const [code, setCode] = useState("");
  const [finding, setFinding] = useState(false);
  const [queue, setQueue] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [choices, setChoices] = useState<BuyItem[]>([]);
  const [hit, setHit] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const scan = useRef<HTMLInputElement>(null);
  const share = useRef<HTMLLabelElement>(null);

  const inputs: BuyInputs = useMemo(() => ({ days, recentDays: view.recentDays, budget, ...(newShare !== undefined ? { newShare } : {}) }), [days, view.recentDays, budget, newShare]);
  const order = useMemo(() => buildOrder(data, edits, inputs), [data, edits, inputs]);

  // Put back unsaved work, once, after the page is on the screen.
  useEffect(() => {
    const kept = stash.read();
    if (!kept) return;
    setAddedIds(kept.added ?? []);
    setTyped(kept.typed ?? start.typed);
    if (kept.inputs.recentDays !== view.recentDays) onWindow(kept.inputs.recentDays);
    setEdits(kept.edits);
    setDays(kept.inputs.days);
    setBudget(kept.inputs.budget);
    setNewShare(kept.inputs.newShare);
    setNotes(kept.notes);
    setDirty(true);
    setRestored(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (dirty) stash.write({ edits, inputs, notes, added: addedIds, typed });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty, edits, inputs, notes, addedIds, typed, version]);

  // What a restored or re-windowed order still needs to read about the added products.
  const missing = useMemo(() => {
    const have = new Set([...view.items, ...(read.days === view.recentDays ? read.items : [])].map((i) => i.itemId));
    return addedIds.filter((id) => !have.has(id));
  }, [view, read, addedIds]);
  useEffect(() => {
    if (!missing.length || readFailed) return;
    let gone = false;
    const days = view.recentDays;
    lookUp({ itemIds: missing }).then(
      (items) => {
        if (gone) return;
        setRead((r) => ({ days, items: [...(r.days === days ? r.items.filter((x) => !items.some((i) => i.itemId === x.itemId)) : []), ...items] }));
        // One that no longer exists in Shopify can't be ordered.
        const found = new Set(items.map((i) => i.itemId));
        setAddedIds((ids) => ids.filter((id) => found.has(id) || !missing.includes(id)));
      },
      () => !gone && setReadFailed(true),
    );
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missing, readFailed]);
  const sent = useRef<unknown[]>([]);
  useEffect(() => {
    if (!saved) return;
    setHandle(saved.handle);
    setVersion(saved.version);
    setRestored(false);
    stash.write(null);
    // Something typed while the save was on its way is still unsaved, and is kept under the new version.
    if ([edits, inputs, notes].every((v, i) => v === sent.current[i])) setDirty(false);
    setEdits((all) => (Object.values(all).some((e) => e.was) ? Object.fromEntries(Object.entries(all).map(([id, { was: _w, ...e }]) => [id, e])) : all));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved]);

  /** Whether a change would put a new item on the order before its share is set. */
  const refuse = useRef<(itemId: string) => boolean>(() => false);
  const { change, remove } = useMemo(() => {
    const change: Change = (itemId, c) => {
      if ((c.qty || c.must) && refuse.current(itemId)) return;
      setDirty(true);
      setEdits((all) => ({ ...all, [itemId]: { ...all[itemId], ...c, ...(c.qty !== undefined ? { fresh: undefined } : {}) } }));
    };
    const remove = (itemId: string) => {
      if (!isTypedId(itemId)) return change(itemId, { qty: undefined, fresh: undefined });
      setDirty(true);
      setTyped((all) => all.filter((t) => typedItemId(t.product) !== itemId));
      setEdits(({ [itemId]: _gone, ...rest }) => rest);
    };
    return { change, remove };
  }, []);

  function discard() {
    stash.write(null);
    setEdits(start.edits);
    setDays(start.inputs.days);
    setBudget(start.inputs.budget);
    setNewShare(start.inputs.newShare);
    setTyped(start.typed);
    setNotes(start.notes);
    setAddedIds([]);
    setRead({ days: view.recentDays, items: [] });
    setDirty(false);
    setRestored(false);
  }

  function goTo(itemId: string) {
    setFilter("");
    setHit(itemId);
    setMessage(null);
    window.setTimeout(() => document.getElementById(`item-${itemId}`)?.scrollIntoView({ block: "center", behavior: "smooth" }), 60);
  }

  /** A new item can be added only once its share of the budget is set. */
  function needsShare(): boolean {
    if (newShare !== undefined) return false;
    setMessage("This is a new item: it had no sales in the last 12 months. Set the share for new items first, then add it.");
    share.current?.querySelector("input")?.focus();
    return true;
  }

  refuse.current = (itemId) => {
    const item = edits[itemId]?.qty === undefined && data.items.find((i) => i.itemId === itemId);
    return !!item && isNewItem(item, data) && needsShare();
  };

  /** Puts a product that isn't in Shopify on the order. Says what is wrong, or null when it is added. */
  function addTyped(t: { name: string; itemNumber: string; cost: string; perDozen: boolean; qty: number | undefined; requests: BuyRequest[] }): string | null {
    const product = cleanTyped(t);
    if (!product) return `Type a name of up to ${TYPED_LIMITS.name} letters, and an item number of up to ${TYPED_LIMITS.itemNumber}.`;
    if (!t.qty) return "Type how many to order.";
    if (t.cost.trim() && !isPrice(t.cost)) return "Type the price like 12.50.";
    const id = typedItemId(product);
    if (typed.some((x) => typedItemId(x.product) === id)) {
      if (!t.requests.length) return "That product is already on this order.";
      // More customers asked for a product already typed: they join its line.
      setTyped((all) => all.map((x) => (typedItemId(x.product) === id ? { ...x, requests: [...x.requests.filter((r) => !t.requests.some((n) => n.ref === r.ref)), ...t.requests] } : x)));
      change(id, { qty: (edits[id]?.qty ?? 0) + t.qty, ...(t.cost.trim() ? { cost: t.cost.trim(), perDozen: t.perDozen || undefined } : {}) });
      goTo(id);
      return null;
    }
    if (!t.requests.length && newShare === undefined) return "Set the share for new items first, then add it.";
    setTyped((all) => [...all, { product, requests: t.requests }]);
    setDirty(true);
    // Nothing is kept from an earlier line with the same name.
    setEdits((all) => ({ ...all, [id]: { qty: t.qty!, ...(t.cost.trim() ? { cost: t.cost.trim(), ...(t.perDozen ? { perDozen: true } : {}) } : {}) } }));
    goTo(id);
    return null;
  }

  /** False when it can't be added yet. */
  function show(item: BuyItem): boolean {
    setChoices([]);
    const there = Object.values(order.sections).flat().find((r) => r.item.itemId === item.itemId);
    if (there?.edit.qty === undefined && isNewItem(item, data) && needsShare()) return false;
    if (!data.items.some((i) => i.itemId === item.itemId)) {
      setRead((r) => ({ days: view.recentDays, items: [...(r.days === view.recentDays ? r.items.filter((i) => i.itemId !== item.itemId) : []), item] }));
      setAddedIds((ids) => (ids.includes(item.itemId) ? ids : [...ids, item.itemId]));
    }
    const row = Object.values(order.sections).flat().find((r) => r.item.itemId === item.itemId);
    // Not on the order yet: put it there at 0, for the buyer to set.
    if (!row || (row.line.status !== "order" && row.edit.qty === undefined)) change(item.itemId, { qty: 0 });
    goTo(item.itemId);
    return true;
  }

  async function find(ask: { code?: string; itemIds?: string[] }) {
    const here = data.items.filter((i) => (ask.itemIds ? ask.itemIds.includes(i.itemId) : [i.barcode, i.sku, i.offer?.vendorItemId, i.typed?.itemNumber].includes(ask.code)));
    if (here.length === 1) return void show(here[0]!);
    if (here.length > 1) return setChoices(here);
    setFinding(true);
    setMessage(null);
    let next = true;
    try {
      const items = await lookUp(ask);
      if (!items.length) setMessage(`No product found for ${ask.code ?? "that pick"}. Use Search by name, or check the code.`);
      else if (items.length === 1) next = show(items[0]!);
      else setChoices(items);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setFinding(false);
      // Not when the buyer was sent to the share box.
      if (next) scan.current?.focus();
    }
  }

  function onScan(e: FormEvent) {
    e.preventDefault();
    const c = code.trim();
    setCode("");
    if (c) setQueue((q) => [...q, c]);
  }
  // Scans are looked up one at a time, in order.
  useEffect(() => {
    if (finding || !queue.length) return;
    setQueue((q) => q.slice(1));
    void find({ code: queue[0]! });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finding, queue]);

  const badPrice = Object.values(edits).some((e) => e.cost && !isPrice(e.cost));
  const badBudget = budget.trim() !== "" && !isPrice(budget);
  const lines = useMemo(() => planLines(order), [order]);
  const priceMoved = Object.values(edits).some((e) => e.was);
  const unsaved = dirty || priceMoved || !version;
  const tooMany = lines.length > 1024;
  const noShare = order.newItems.products > 0 && newShare === undefined;
  function save() {
    sent.current = [edits, inputs, notes];
    onSave({ handle, version, distributor: view.distributor.handle, plannedDate: view.saved?.plannedDate ?? view.today, days, recentDays: view.recentDays, budget: budget.trim(), ...(newShare !== undefined ? { newItemShare: newShare } : {}), notes, lines });
  }

  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (r: Row) => {
    const text = `${r.item.title} ${r.item.barcode ?? ""} ${r.item.sku ?? ""} ${r.item.offer?.vendorItemId ?? ""} ${r.item.typed?.itemNumber ?? ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  };
  const list = (section: Section, rows: Row[]) => rows.filter(matches).map((r) => <ItemRow key={r.item.itemId} row={r} section={section} hit={hit === r.item.itemId} recentDays={view.recentDays} onChange={change} onRemove={remove} />);
  const apart = (section: Section, title: string, why: string, openAtFirst: boolean) => {
    const rows = order.sections[section];
    if (!rows.length) return null;
    return (
      <section>
        <details open={openAtFirst || words.length > 0 || undefined}>
          <summary>
            <h3>
              {title} ({rows.length})
            </h3>
            <div className="small">{why}</div>
          </summary>
          {list(section, rows)}
        </details>
      </section>
    );
  };
  const set = Object.values(edits).some((e) => e.qty !== undefined);

  return (
    <div className="bo">
      <style>{CSS}</style>
      {restored ? (
        <div className="note">
          Your unsaved changes from last time are back. <button type="button" className="link" onClick={discard}>Discard them</button>
        </div>
      ) : null}
      <div className="inputs">
        <label>
          Days until the next order
          <NumberBox label="Days until the next order" min={0} value={days} empty={0} onChange={(d) => (setDays(d ?? 0), setDirty(true))} />
        </label>
        <label>
          Budget (optional)
          <input type="text" inputMode="decimal" aria-label="Budget" placeholder="$" className={badBudget ? "bad" : ""} value={budget} onChange={(e) => (setBudget(e.target.value), setDirty(true))} />
        </label>
        <label>
          Recent sales, days
          <WindowBox key={view.recentDays} value={view.recentDays} busy={busy} onWindow={(d) => (setDirty(true), setReadFailed(false), onWindow(d))} />
        </label>
        {set ? (
          <button type="button" onClick={() => (setEdits(recalculate(edits)), setDirty(true))}>
            Recalculate all quantities
          </button>
        ) : null}
      </div>
      <Bills view={view} />
      {!view.sales ? <div className="note bad">No sales have been read yet, so nothing can be suggested. Go back to All orders and press Refresh sales.</div> : null}
      {view.sales && !view.hasOffers ? (
        <div className="note">There are no saved prices from {view.distributor.name} yet, so this list is every product with {view.distributor.name} as its Vendor, at Shopify's Cost per item. Some may not be sold by them.</div>
      ) : null}

      <div className="bar">
        <span>
          <b>{money(order.total)}</b> <span className="small">{count(order.products, "product")}, {count(order.units, "unit")}</span>
        </span>
        {order.budgetLeft !== null ? <span>{money(order.budgetLeft)} of the budget left</span> : null}
        {order.overBudget ? <span style={{ color: "#8e1f0b" }}>{money(order.overBudget)} over the budget</span> : null}
        {order.newItems.over ? <span style={{ color: "#8e1f0b" }}>New items are {money(order.newItems.over)} over their share</span> : null}
        {order.shortOfMinimum ? <span>{money(order.shortOfMinimum)} under their {money(view.orderMinimum)} minimum</span> : null}
        {order.payback ? (
          <span title={`What this order's own sales should bring in by ${view.daysToPay ? "the day its invoice is due" : "the next order"}. A guide only. New items count as zero, unless a customer asked for them.`}>
            Expected back by {day(addDays(view.today, order.payback.days))}: {money(order.payback.back)} of {money(order.total)} (<strong>{order.payback.percent}%</strong>)
          </span>
        ) : null}
        {view.daysToPay === undefined && !view.noPaybackTarget ? (
          <span className="small">
            To see what the order should earn back in time, add their days to pay on <s-link href="/app/distributors">Distributors</s-link>.
          </span>
        ) : null}
        {order.withoutCost ? <span>{count(order.withoutCost, "item")} without a cost, not in the total</span> : null}
        <span className="end">
          {!unsaved ? (
            <button type="button" onClick={() => onOpenOrder(handle)}>
              Purchase order
            </button>
          ) : null}
          <button type="button" className="main" disabled={busy || badPrice || badBudget || tooMany || noShare || missing.length > 0 || !unsaved} onClick={save}>
            {busy ? "Working…" : unsaved ? "Save draft" : "Saved"}
          </button>
        </span>
      </div>
      {error ? <div className="note bad">{error}</div> : null}
      {missing.length ? (
        <div className="note">
          {readFailed ? "The products you added couldn't be read, so the list isn't complete. " : "Reading the products you added…"}
          {readFailed ? <button type="button" className="link" onClick={() => setReadFailed(false)}>Try again</button> : null}
        </div>
      ) : null}
      {badPrice || badBudget ? <div className="note bad">Type prices like 12.50. The boxes in red need fixing before you can save.</div> : null}
      {tooMany ? <div className="note bad">An order can hold 1,024 products and this one has {lines.length}. Set a budget or a shorter time.</div> : null}

      {noShare ? <div className="note bad">There are new items on this order. Set their share below before you save.</div> : null}

      <NewItems view={view} order={order} typed={typed} share={newShare} shareRef={share} hasBudget={isPrice(budget)} onShare={(v) => (setNewShare(v), setDirty(true))} onAdd={addTyped} />

      <form className="scan" onSubmit={onScan}>
        <input ref={scan} type="text" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Scan or type a barcode to find or add a product" aria-label="Barcode, SKU or item number" />
        <button
          type="button"
          disabled={finding}
          onClick={async () => {
            const itemId = await pick();
            if (itemId) void find({ itemIds: [itemId] });
          }}
        >
          {finding ? "Looking…" : "Search by name"}
        </button>
      </form>
      {message ? <div className="note">{message}</div> : null}
      {choices.length ? (
        <div className="note">
          More than one product has that code. Which one?
          {choices.map((c) => (
            <div key={c.itemId} style={{ marginTop: 6 }}>
              <button type="button" onClick={() => show(c)}>
                {c.title}
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <input type="text" style={{ width: "100%" }} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Show only products with these words" aria-label="Filter the list" />

      <section>
        <h3>On this order ({order.sections.order.length})</h3>
        {order.sections.order.length ? list("order", order.sections.order) : <p className="small">Nothing needs ordering for this many days. Add products below, or scan one.</p>}
      </section>
      {order.addOns.length ? (
        <section>
          <details open={!!order.shortOfMinimum || undefined}>
            <summary>
              <h3>Room for more ({order.addOns.length})</h3>
              <div className="small">They sell, and run out within 30 days. Shortest first.</div>
            </summary>
            {list("enough", order.addOns)}
          </details>
        </section>
      ) : null}
      {apart("bring_back", "Bring back?", "Out of stock and not sold lately, but they sold earlier in the year. Best sellers first.", true)}
      {apart("your_call", "Your call", "Out of stock, but one pack would last over 120 days.", true)}
      {apart("vendor_only", "Check they sell it", `Their Vendor in Shopify is ${view.distributor.name}, but no invoice or price from them shows it.`, false)}
      {apart("enough", "Enough in stock", "What is on hand or on order covers the period.", false)}
      {apart("slow", "Left out", "They barely sell, or one pack would last over 120 days.", false)}
      <section>
        <label style={{ display: "grid", gap: 4 }}>
          Notes
          <textarea rows={3} value={notes} onChange={(e) => (setNotes(e.target.value), setDirty(true))} style={{ border: "1px solid #8a8a8a", borderRadius: 8, padding: 8, fontSize: 16 }} />
        </label>
      </section>
    </div>
  );
}

function WindowBox({ value, busy, onWindow }: { value: number; busy: boolean; onWindow(d: number): void }) {
  const [text, setText] = useState(String(value));
  const apply = () => {
    const n = Number(text);
    if (Number.isInteger(n) && n >= 7 && n <= 365) {
      if (n !== value) onWindow(n);
    } else setText(String(value));
  };
  return <input type="text" inputMode="numeric" aria-label="Recent sales, days" disabled={busy} value={text} onChange={(e) => setText(e.target.value)} onBlur={apply} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />;
}

/** What is still owed, beside the budget. Bills are marked paid on their own page: this screen writes only orders. */
function Bills({ view }: { view: BuildOrderView }) {
  if (!view.bills) return <p className="small">The unpaid bills couldn't be read. Reload the page to try again.</p>;
  const { groups, total } = view.bills;
  if (!groups.length) return <p className="small">No unpaid bills from invoices received in the app.</p>;
  const says = (g: (typeof groups)[number]) => (g.kind === "overdue" ? "overdue" : g.kind === "week" ? `due ${day(g.from!)} to ${day(g.to!)}` : "no due date");
  return (
    <p style={{ margin: "12px 0" }}>
      <b>{money(total)} in unpaid bills</b>
      {groups.map((g) => (
        <span key={g.from ?? g.kind} style={g.kind === "overdue" ? { color: "#8e1f0b" } : undefined}>
          {" · "}
          {money(g.total)} {says(g)}
        </span>
      ))}{" "}
      <s-link href="/app/bills">See the bills</s-link>
    </p>
  );
}

/** The share of the budget for items nobody has bought before, what customers asked for, and a box to type a product that isn't in Shopify. */
function NewItems({ view, order, typed, share, shareRef, hasBudget, onShare, onAdd }: {
  view: BuildOrderView;
  order: Order;
  typed: TypedLine[];
  share: number | undefined;
  shareRef: RefObject<HTMLLabelElement>;
  hasBudget: boolean;
  onShare(v: number | undefined): void;
  onAdd(t: { name: string; itemNumber: string; cost: string; perDozen: boolean; qty: number | undefined; requests: BuyRequest[] }): string | null;
}) {
  const blank = { name: "", itemNumber: "", cost: "", perDozen: false, qty: undefined as number | undefined, requests: [] as BuyRequest[] };
  const [form, setForm] = useState<typeof blank | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { newItems, bringBack } = order;
  const last = view.lastNewItems;
  const onOrder = new Set(typed.flatMap((t) => t.requests.map((r) => r.ref)));
  const open = (f: typeof blank) => (setForm(f), setProblem(null));
  const days = view.sales?.firstDay ? Math.round((Date.parse(view.sales.throughDay) - Date.parse(view.sales.firstDay)) / 86_400_000) : null;
  return (
    <div className="panel">
      <h3>New items and requests</h3>
      <div className="inputs">
        <label ref={shareRef}>
          {/* The cursor can be sent here between two scans: a barcode must not set the share to its first digits. */}
          Share for new items, %
          <NumberBox label="Share for new items, percent" value={share} max={100} clearBad onChange={onShare} />
        </label>
        <span>
          {newItems.products
            ? `${count(newItems.products, "new item")}, ${money(newItems.amount)}${newItems.allowed !== null ? ` of ${money(newItems.allowed)}` : ""} (${newItems.percent}% of the ${hasBudget ? "budget" : "order"})`
            : newItems.allowed !== null
              ? `Up to ${money(newItems.allowed)} for new items`
              : "Set it before adding a new item."}
          <div className="small">
            {last ? `Last order (${day(last.plannedDate)}): ${last.set !== undefined ? `set to ${last.set}%, ` : ""}${last.used}% used. ` : ""}
            New means no sales in 12 months{days !== null && days < 330 ? `, but only ${days} days of sales have been read, so an older seller counts as new too` : ""}. Items customers asked for don't use the share.
          </div>
          {bringBack.products ? <div className="small">"Bring back" items on this order: {count(bringBack.products, "item")}, {money(bringBack.amount)}. They have no limit.</div> : null}
        </span>
      </div>
      {view.notInCatalog.length ? <div className="small">Customers asked for these, and you don't carry them:</div> : null}
      {view.notInCatalog.map((r) => {
        const left = r.asked.filter((a) => !onOrder.has(a.ref));
        return (
          <div key={r.asked[0]!.ref} className="ask">
            <div>
              {r.notes.join("; ") || (r.barcode ? `Barcode ${r.barcode}` : "No description")}
              <div className="small">
                {count(r.units, "unit")} in {count(r.requests, "request")}
                {r.notes.length && r.barcode ? ` · barcode ${r.barcode}` : ""}
                {r.link && /^https?:\/\//.test(r.link) ? <> · <a href={r.link} target="_blank" rel="noreferrer">product page</a></> : null}
                {r.photos.length ? ` · ${count(r.photos.length, "photo")} in the request` : ""}
              </div>
            </div>
            {left.length ? (
              <button type="button" onClick={() => open({ ...blank, name: r.notes[0] ?? "", qty: left.reduce((n, a) => n + a.quantity, 0), requests: left })}>
                Add to this order
              </button>
            ) : (
              <span className="small">On this order</span>
            )}
          </div>
        );
      })}
      {view.unconfirmed.length ? <p className="small">Only described, so they don't count: {view.unconfirmed.map((u) => `${u.text} (${u.quantity}, ${day(u.requestedAt)})`).join("; ")}</p> : null}
      {form ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const wrong = onAdd(form);
            setProblem(wrong);
            if (!wrong) setForm(null);
          }}
        >
          <div className="inputs">
            <label className="wide">
              Product name
              <input type="text" autoFocus value={form.name} maxLength={TYPED_LIMITS.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label>
              Their item number
              <input type="text" value={form.itemNumber} maxLength={TYPED_LIMITS.itemNumber} onChange={(e) => setForm({ ...form, itemNumber: e.target.value })} />
            </label>
            <label>
              {form.perDozen ? "Price per dozen" : "Price per unit"}
              <input type="text" inputMode="decimal" className={form.cost && !isPrice(form.cost) ? "bad" : ""} value={form.cost} onChange={(e) => setForm({ ...form, cost: e.target.value })} />
            </label>
            <label style={{ display: "flex", alignItems: "center", minHeight: 40 }}>
              <input type="checkbox" style={{ width: 20, height: 20 }} checked={form.perDozen} onChange={(e) => setForm({ ...form, perDozen: e.target.checked })} /> Per dozen
            </label>
            <label>
              Quantity
              <NumberBox label="Quantity to order" min={1} value={form.qty} onChange={(qty) => setForm((f) => f && { ...f, qty })} />
            </label>
            <button type="submit" className="main">Add</button>
            <button type="button" onClick={() => setForm(null)}>Cancel</button>
          </div>
          {problem ? <div className="note bad">{problem}</div> : null}
        </form>
      ) : (
        <button type="button" onClick={() => open(blank)}>
          Type a product that isn't in Shopify
        </button>
      )}
    </div>
  );
}
