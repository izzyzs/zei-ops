import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { PrismaClient } from "@prisma/client";
import { databaseFingerprint, FINGERPRINT_SETTINGS, type Fingerprint } from "@zei-ops/ledger-postgres";
import { prismaSql } from "./prismaSql.server";

/** The nightly database dump to the backups bucket (step 5b). See backup.server.ts. */

const env = (k: string) => (process.env[k] ?? "").trim();

/** The raw-query part of a Prisma transaction client (typed here so the SQLite-generated client also checks). */
type Tx = {
  $queryRawUnsafe(query: string, ...values: unknown[]): Promise<unknown>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
};

export type DumpReport = { key: string; bytes: number; sha256: string; at: string; fingerprintKey: string; fingerprint: Fingerprint };

/** libpq settings from a connection URL, so the password is never on a command line. */
export function pgEnv(url: string): Record<string, string> {
  const u = new URL(url);
  const e: Record<string, string> = {
    PGHOST: decodeURIComponent(u.hostname),
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")),
  };
  const ssl = u.searchParams.get("sslmode");
  if (ssl) e.PGSSLMODE = ssl;
  return e;
}

function pgDump(url: string, snapshot?: string): Promise<Buffer> {
  const env = pgEnv(url);
  const redact = (t: string) => (env.PGPASSWORD ? t.split(env.PGPASSWORD).join("***") : t);
  return new Promise((resolve, reject) => {
    // Custom format is compressed and restores with pg_restore. Extensions are
    // left out: the app's migrations use none, and the ones a host adds for its
    // own monitoring would stop a restore on any other Postgres.
    const args = ["--format=custom", "--no-owner", "--no-privileges", "--exclude-extension=*", ...(snapshot ? [`--snapshot=${snapshot}`] : [])];
    const p = spawn("pg_dump", args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (b: Buffer) => out.push(b));
    p.stderr.on("data", (b: Buffer) => (err += b.toString()));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`pg_dump exited ${code}: ${redact(err).slice(0, 500)}`))));
  });
}

/**
 * Dumps the database and fingerprints it from one snapshot: a repeatable-read
 * transaction exports its snapshot, fingerprints every table, and pg_dump
 * dumps that same snapshot while the transaction stays open. So the
 * fingerprint describes exactly what is in the dump, whatever was written
 * meanwhile, and the restore test can compare against it.
 */
export async function dumpWithFingerprint(url: string): Promise<{ dump: Buffer; fingerprint: Fingerprint }> {
  const client = new PrismaClient({ datasourceUrl: url });
  try {
    return await client.$transaction(
      async (tx: Tx) => {
        const [row] = (await tx.$queryRawUnsafe("SELECT pg_export_snapshot() AS snapshot")) as { snapshot: string }[];
        for (const s of FINGERPRINT_SETTINGS) await tx.$executeRawUnsafe(s.replace(/^SET /, "SET LOCAL "));
        const fingerprint = await databaseFingerprint(prismaSql(tx, true));
        const dump = await pgDump(url, row!.snapshot);
        return { dump, fingerprint };
      },
      { isolationLevel: "RepeatableRead" as never /* the local client is typed for SQLite */, timeout: 30 * 60_000, maxWait: 30_000 },
    );
  } finally {
    await client.$disconnect();
  }
}

/** The fingerprint of the database at `url`, read in one consistent snapshot. */
export async function fingerprintOf(url: string): Promise<Fingerprint> {
  const client = new PrismaClient({ datasourceUrl: url });
  try {
    return await client.$transaction(
      async (tx: Tx) => {
        for (const s of FINGERPRINT_SETTINGS) await tx.$executeRawUnsafe(s.replace(/^SET /, "SET LOCAL "));
        return databaseFingerprint(prismaSql(tx, true));
      },
      { isolationLevel: "RepeatableRead" as never /* the local client is typed for SQLite */, timeout: 30 * 60_000, maxWait: 30_000 },
    );
  } finally {
    await client.$disconnect();
  }
}

/** Dumps the app's Postgres database and uploads it to the backups bucket. */
export async function dumpDatabase(now = new Date()): Promise<DumpReport> {
  const url = env("DIRECT_DATABASE_URL") || env("DATABASE_URL");
  if (!/^postgres(ql)?:/.test(url)) throw new Error("The database dump needs a Postgres DATABASE_URL");
  const endpoint = env("BACKUP_S3_ENDPOINT").replace(/\/+$/, "");
  const bucket = env("BACKUP_S3_BUCKET");
  const accessKeyId = env("BACKUP_S3_ACCESS_KEY_ID");
  const secretAccessKey = env("BACKUP_S3_SECRET_ACCESS_KEY");
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new Error("Backup bucket not configured (BACKUP_S3_*)");

  const { dump, fingerprint } = await dumpWithFingerprint(url);
  const at = now.toISOString();
  const key = `db/${at.slice(0, 10)}/${at.replace(/[:.]/g, "-")}.dump`;
  const fingerprintKey = key.replace(/\.dump$/, ".json");
  const sha256 = createHash("sha256").update(dump).digest("hex");
  const s3 = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: env("BACKUP_S3_REGION") || "auto" });
  const res = await s3.fetch(`${endpoint}/${bucket}/${key}`, {
    method: "PUT",
    body: new Uint8Array(dump.buffer as ArrayBuffer, dump.byteOffset, dump.length), // a view, not a copy
    headers: { "content-type": "application/octet-stream", "x-amz-meta-sha256": sha256 },
  });
  if (!res.ok) throw new Error(`Upload to the backups bucket failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  // Beside the dump: what the restore test must get back from it.
  const fp = await s3.fetch(`${endpoint}/${bucket}/${fingerprintKey}`, {
    method: "PUT",
    body: JSON.stringify({ dump: key, sha256, at, fingerprint }, null, 2),
    headers: { "content-type": "application/json" },
  });
  if (!fp.ok) throw new Error(`Upload of the dump's fingerprint failed: ${fp.status} ${(await fp.text()).slice(0, 300)}`);
  return { key, bytes: dump.length, sha256, at, fingerprintKey, fingerprint };
}

