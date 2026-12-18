import { createServer, type IncomingMessage } from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dumpDatabase } from "../apps/shopify-admin/app/dump.server";

/**
 * The nightly dump on a real Postgres (ZEI_OPS_TEST_PG_URL, CI) uploaded to a
 * stand-in S3 endpoint that records the signed PUT.
 */
const url = process.env.ZEI_OPS_TEST_PG_URL;

describe("the database dump", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses without a Postgres database or a bucket", async () => {
    vi.stubEnv("DIRECT_DATABASE_URL", "");
    vi.stubEnv("DATABASE_URL", "file:dev.sqlite");
    await expect(dumpDatabase()).rejects.toThrow(/Postgres/);
    vi.stubEnv("DATABASE_URL", "postgresql://x@localhost/x");
    vi.stubEnv("BACKUP_S3_BUCKET", "");
    await expect(dumpDatabase()).rejects.toThrow(/BACKUP_S3/);
  });

  it.skipIf(!url)("dumps with pg_dump and PUTs it, signed, under db/<date>/", async () => {
    const got: { method?: string; path?: string; auth?: string; body: Buffer }[] = [];
    const server = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        got.push({ method: req.method, path: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks) });
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    vi.stubEnv("DIRECT_DATABASE_URL", "");
    vi.stubEnv("DATABASE_URL", url!);
    vi.stubEnv("BACKUP_S3_ENDPOINT", `http://127.0.0.1:${port}/`);
    vi.stubEnv("BACKUP_S3_BUCKET", "backups");
    vi.stubEnv("BACKUP_S3_ACCESS_KEY_ID", "test-key");
    vi.stubEnv("BACKUP_S3_SECRET_ACCESS_KEY", "test-secret");
    try {
      const r = await dumpDatabase(new Date("2026-12-18T23:15:00.000Z"));
      expect(r.key).toBe("db/2026-12-18/2026-12-18T23-15-00-000Z.dump");
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({ method: "PUT", path: `/backups/${r.key}` });
      expect(got[0]!.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=test-key\//);
      expect(got[0]!.body.subarray(0, 5).toString()).toBe("PGDMP"); // pg_dump custom format
      expect(r.bytes).toBe(got[0]!.body.length);
      expect(r.sha256).toBe(createHash("sha256").update(got[0]!.body).digest("hex"));
    } finally {
      server.close();
    }
  }, 60_000);
});
