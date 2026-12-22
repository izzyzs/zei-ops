import { describe, expect, it, vi } from "vitest";
import { emptyHeader, finalizeExtraction, type ExtractionResult } from "@zei-ops/core";
import { readState, runRead, type ReadRow, type ReadStore } from "../apps/shopify-admin/app/invoiceReads";

const by = { name: "vision:test", version: "1", cost_usd: 0.002 };
const good = finalizeExtraction(
  {
    header: { ...emptyHeader(), subtotal: "2.00" },
    lines: [{ vendor_item_id: "AW1", barcode: null, description: "Comb", quantity: 2, backordered: 0, pack_size: 1, unit_cost: "1.00", line_total: "2.00", confidence: 1, source: { page: 1, bbox: [0, 0, 1, 1] } }],
    adjustments: [],
  },
  by,
);
const empty = (errors: string[] = []) => finalizeExtraction({ header: emptyHeader(), lines: [], adjustments: [] }, by, errors);

function memory() {
  const rows = new Map<string, ReadRow>([["r1", { id: "r1", shop: "a", status: "working", result: null, updatedAt: new Date() }]]);
  const store: ReadStore = {
    find: async (shop, id) => (rows.get(id)?.shop === shop ? rows.get(id)! : null),
    touch: async (id) => void (rows.get(id)!.updatedAt = new Date()),
    finish: async (id, result) => void Object.assign(rows.get(id)!, { status: "done", result: JSON.stringify(result) }),
  };
  return { rows, store };
}

describe("an AI read in the background", () => {
  it("is working until its result is saved", async () => {
    const { store } = memory();
    let finish!: (r: ExtractionResult) => void;
    const run = runRead(store, "r1", () => new Promise((r) => (finish = r)));
    expect(await readState(store, "a", "r1")).toEqual({ status: "working" });
    finish(good);
    await run;
    expect(await readState(store, "a", "r1")).toEqual({ status: "done", result: good });
  });

  it("shows the reader's error, or that no lines were found", async () => {
    const { store } = memory();
    await runRead(store, "r1", async () => empty(["The AI reader is busy. Try again in a minute."]));
    expect(await readState(store, "a", "r1")).toEqual({ status: "failed", error: "The AI reader is busy. Try again in a minute." });
    await runRead(store, "r1", async () => empty());
    expect(await readState(store, "a", "r1")).toMatchObject({ status: "failed", error: expect.stringContaining("No product lines") });
  });

  it("stays alive through a long read, and shows as interrupted after a restart", async () => {
    vi.useFakeTimers();
    try {
      const { store } = memory();
      let finish!: (r: ExtractionResult) => void;
      const run = runRead(store, "r1", () => new Promise((r) => (finish = r)));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(await readState(store, "a", "r1", new Date())).toEqual({ status: "working" });
      finish(good);
      await run;

      const cut = memory(); // its process died: nobody marks it alive
      expect(await readState(cut.store, "a", "r1", new Date(Date.now() + 61_000))).toMatchObject({ status: "failed", error: expect.stringContaining("interrupted") });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never throws when the result can't be saved", async () => {
    const { store } = memory();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runRead({ ...store, finish: async () => { throw new Error("database is down"); } }, "r1", async () => good)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("one shop can't see another's read", async () => {
    const { store } = memory();
    expect(await readState(store, "b", "r1")).toMatchObject({ status: "failed" });
  });
});
