import { StockChangeRefused, type AdjustReason, type InventoryChange, type InventoryStore, type LedgerEntry, type LedgerStore } from "./ports";

/**
 * The Adjust stock screen (build step 5a): a manual stock change with a
 * reason, written to the ledger first (L2), then to Shopify with the same
 * key (R1, R2), then confirmed. Shopify's compare and swap refuses the change
 * if the count moved since the screen showed it.
 */

export type AdjustStockReason = Exclude<AdjustReason, "received">;

/** The screen's labels for each reason (Shopify reason → what staff see). */
export const ADJUST_REASON_LABELS: Record<AdjustStockReason, string> = {
  damaged: "Damaged",
  shrinkage: "Lost or stolen",
  correction: "Recount",
};

export interface AdjustInput {
  /** A fresh id from the screen, one per save; a retry reuses it. */
  id: string;
  itemId: string;
  /** "count": the new on-hand count; "change": units to add (+) or remove (−). */
  mode: "count" | "change";
  quantity: number;
  reason: AdjustStockReason;
  /** The on-hand and available counts the screen showed. */
  onHandShown: number;
  availableShown: number;
  enteredBy: string;
  note?: string;
}

export class AdjustError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdjustError";
  }
}

const ID = /^[A-Za-z0-9_-]{8,64}$/;

export const adjustKey = (id: string) => `adj-${id}`;

/** The stock change an Adjust stock save makes, or why it is refused. Pure. */
export function planAdjust(input: AdjustInput): InventoryChange {
  if (!ID.test(input.id)) throw new AdjustError("Bad adjustment id.");
  if (!Number.isInteger(input.quantity)) throw new AdjustError("Enter a whole number.");
  if (!(input.reason in ADJUST_REASON_LABELS)) throw new AdjustError("Pick a reason.");
  if (input.mode === "count" && input.quantity < 0) throw new AdjustError("A count can't be below 0.");
  const delta = input.mode === "count" ? input.quantity - input.onHandShown : input.quantity;
  if (delta === 0) throw new AdjustError(input.mode === "count" ? "That is already the count. Nothing to change." : "Enter a change other than 0.");
  if (input.reason !== "correction" && delta > 0) {
    throw new AdjustError(`${ADJUST_REASON_LABELS[input.reason]} can only remove units. Use Recount to add units.`);
  }
  if (input.onHandShown + delta < 0) throw new AdjustError(`That would leave ${input.onHandShown + delta} on hand. Use Recount with the real count.`);
  const key = adjustKey(input.id);
  return {
    itemId: input.itemId,
    delta,
    reason: input.reason,
    idempotencyKey: key,
    referenceId: key,
    changeFromQuantity: input.availableShown,
  };
}

export function adjustLedgerEntry(change: InventoryChange, input: Pick<AdjustInput, "enteredBy" | "note">): LedgerEntry {
  const note = input.note?.trim();
  return {
    key: change.idempotencyKey,
    itemId: change.itemId,
    lotHandle: "",
    delta: change.delta,
    reason: change.reason,
    enteredBy: input.enteredBy,
    ...(note ? { note: note.slice(0, 500) } : {}),
    ...(change.changeFromQuantity !== undefined ? { changeFromQuantity: change.changeFromQuantity } : {}),
  };
}

export type AdjustResult =
  | { status: "saved"; change: InventoryChange }
  /** Shopify refused: the count moved (stale) or another error. Nothing changed; the entry is cancelled. */
  | { status: "refused"; stale: boolean; message: string }
  /** Unknown outcome (lost answer). The entry stays pending for Retry with the same request. */
  | { status: "pending"; message: string };

/** Steps 1–3 for a change already planned (a save, or a retry of a pending one). */
export async function postAdjust(deps: { inventory: InventoryStore; ledger: LedgerStore }, change: InventoryChange, entry: LedgerEntry): Promise<AdjustResult> {
  await deps.ledger.writePending([entry]);
  try {
    await deps.inventory.adjust(change);
  } catch (e) {
    if (e instanceof StockChangeRefused) {
      await deps.ledger.cancel([change.idempotencyKey]);
      return { status: "refused", stale: e.stale, message: e.message };
    }
    return { status: "pending", message: e instanceof Error ? e.message : String(e) };
  }
  await deps.ledger.confirm([change.idempotencyKey]);
  return { status: "saved", change };
}

export async function adjustStock(deps: { inventory: InventoryStore; ledger: LedgerStore }, input: AdjustInput): Promise<AdjustResult> {
  const change = planAdjust(input);
  return postAdjust(deps, change, adjustLedgerEntry(change, input));
}

/** The same request again from a pending entry (same key, same compare-and-swap count). */
export function changeFromEntry(entry: LedgerEntry): InventoryChange {
  if (!entry.key.startsWith("adj-")) throw new AdjustError("Not an Adjust stock entry.");
  return {
    itemId: entry.itemId,
    delta: entry.delta,
    reason: entry.reason,
    idempotencyKey: entry.key,
    referenceId: entry.key,
    ...(entry.changeFromQuantity !== undefined && entry.changeFromQuantity !== null ? { changeFromQuantity: entry.changeFromQuantity } : {}),
  };
}
