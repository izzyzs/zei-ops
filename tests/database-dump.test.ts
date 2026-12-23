import { createServer, type IncomingMessage } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { compareFingerprints } from "../packages/ledger-postgres/src/fingerprint";
import { dumpDatabase, fingerprintOf } from "../apps/shopify-admin/app/dump.server";
import { restoreCheck } from "../apps/shopify-admin/app/restoreCheck.server";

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
      // Managed hosts add monitoring extensions that other servers don't have.
      const source = new PrismaClient({ datasourceUrl: url });
      await source.$executeRawUnsafe("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
      await source.$disconnect();
      const r = await dumpDatabase(new Date("2026-12-18T23:15:00.000Z"));
      expect(r.key).toBe("db/2026-12-18/2026-12-18T23-15-00-000Z.dump");
      expect(got).toHaveLength(2);
      expect(got[1]).toMatchObject({ method: "PUT", path: `/backups/${r.fingerprintKey}` });
      expect(r.fingerprintKey).toBe("db/2026-12-18/2026-12-18T23-15-00-000Z.json");
      expect(JSON.parse(got[1]!.body.toString()).fingerprint).toEqual(r.fingerprint);
      expect(Object.keys(r.fingerprint).length).toBeGreaterThan(0);

      // The restore test: the dump restored into a fresh database gives the same fingerprint.
      const dumpFile = join(mkdtempSync(join(tmpdir(), "zei-dump-")), "db.dump");
      writeFileSync(dumpFile, got[0]!.body);
      const contents = execFileSync("pg_restore", ["--list", dumpFile], { encoding: "utf8" });
      expect(contents).toContain("TABLE DATA");
      expect(contents).not.toMatch(/EXTENSION|pg_stat_statements/);
      const fresh = `restore_${Date.now().toString(36)}`;
      const admin = new PrismaClient({ datasourceUrl: url });
      await admin.$executeRawUnsafe(`CREATE DATABASE ${fresh}`);
      await admin.$disconnect();
      const target = url!.replace(/\/[^/?]+(\?|$)/, `/${fresh}$1`);
      const check = await restoreCheck({ dumpFile, expected: r.fingerprint, targetUrl: target });
      expect(check.differences).toEqual([]);
      expect(check.ok).toBe(true);
      // And it notices a difference.
      const tampered = structuredClone(r.fingerprint);
      const first = Object.keys(tampered)[0]!;
      tampered[first]!.rows += 1;
      expect(compareFingerprints(tampered, await fingerprintOf(target)).map((d) => d.table)).toEqual([first]);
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
