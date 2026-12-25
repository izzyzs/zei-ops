import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { freshGraphql, longJob } from "../apps/shopify-admin/app/longJob.server";

const after = <T,>(ms: number, value: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => { try { resolve(value()); } catch (e) { reject(e); } }, ms));

describe("a scheduled job that takes longer than the host keeps a quiet connection", () => {
  it("answers a quick job as it is, status included", async () => {
    const res = await longJob(async () => Response.json({ error: "no" }, { status: 500 }), 50);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "no" });
  });

  it("passes on a quick failure", async () => {
    await expect(longJob(async () => { throw new Error("boom"); }, 50)).rejects.toThrow("boom");
  });

  it("keeps a slow job's connection busy, and its answer is still JSON", async () => {
    const res = await longJob(() => after(120, () => Response.json({ products: 3 })), 20);
    const text = await res.text();
    expect(text.length - text.trimStart().length).toBeGreaterThanOrEqual(3);
    expect(JSON.parse(text)).toEqual({ products: 3 });
  });

  for (const [name, work] of [
    ["throws", () => after(80, (): Response => { throw new Error("Shopify stopped it"); })],
    ["answers 500", () => after(80, () => Response.json({ error: "Shopify stopped it" }, { status: 500 }))],
  ] as const) {
    it(`breaks the connection off when a slow job ${name}, after sending the error`, async () => {
      const res = await longJob(work, 20);
      expect(res.status).toBe(200); // already sent
      const server = createServer(async (_req, out) => {
        out.writeHead(200);
        try {
          for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) out.write(chunk);
          out.end();
        } catch {
          out.destroy();
        }
      });
      await new Promise<void>((r) => server.listen(0, r));
      let got = "";
      const read = async () => {
        const r = await fetch(`http://localhost:${(server.address() as { port: number }).port}`);
        const d = new TextDecoder();
        for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) got += d.decode(chunk);
      };
      await expect(read()).rejects.toThrow();
      expect(got).toContain("Shopify stopped it");
      server.close();
    });
  }

  it("carries on when the caller hangs up", async () => {
    let finished = false;
    const res = await longJob(() => after(80, () => ((finished = true), Response.json({}))), 20);
    await res.body!.cancel();
    await after(120, () => null);
    expect(finished).toBe(true);
  });
});

describe("the Admin API caller for long jobs", () => {
  it("makes a new client before the token can run out, and again after a failed renewal", async () => {
    let clock = 0;
    let made = 0;
    let fail = false;
    const make = async () => {
      made++;
      if (fail) throw new Error("no token");
      const n = made;
      return async () => n;
    };
    const graphql = await freshGraphql(make, 1000, () => clock);
    expect(await graphql("q")).toBe(1);
    clock = 999;
    expect(await graphql("q")).toBe(1);
    clock = 1000;
    expect(await Promise.all([graphql("q"), graphql("q")])).toEqual([2, 2]);
    clock = 2000;
    fail = true;
    await expect(graphql("q")).rejects.toThrow("no token");
    fail = false;
    expect(await graphql("q")).toBe(4);
  });
});
