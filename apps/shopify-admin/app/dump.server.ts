import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";

/** The nightly database dump to the backups bucket (step 5b). See backup.server.ts. */

const env = (k: string) => (process.env[k] ?? "").trim();

export type DumpReport = { key: string; bytes: number; sha256: string; at: string };

/** libpq settings from a connection URL, so the password is never on a command line. */
function pgEnv(url: string): Record<string, string> {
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

function pgDump(url: string): Promise<Buffer> {
  const env = pgEnv(url);
  const redact = (t: string) => (env.PGPASSWORD ? t.split(env.PGPASSWORD).join("***") : t);
  return new Promise((resolve, reject) => {
    // Custom format is compressed and restores with pg_restore.
    const p = spawn("pg_dump", ["--format=custom", "--no-owner", "--no-privileges"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (b: Buffer) => out.push(b));
    p.stderr.on("data", (b: Buffer) => (err += b.toString()));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`pg_dump exited ${code}: ${redact(err).slice(0, 500)}`))));
  });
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

  const dump = await pgDump(url);
  const at = now.toISOString();
  const key = `db/${at.slice(0, 10)}/${at.replace(/[:.]/g, "-")}.dump`;
  const sha256 = createHash("sha256").update(dump).digest("hex");
  const s3 = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: env("BACKUP_S3_REGION") || "auto" });
  const res = await s3.fetch(`${endpoint}/${bucket}/${key}`, {
    method: "PUT",
    body: new Uint8Array(dump.buffer as ArrayBuffer, dump.byteOffset, dump.length), // a view, not a copy
    headers: { "content-type": "application/octet-stream", "x-amz-meta-sha256": sha256 },
  });
  if (!res.ok) throw new Error(`Upload to the backups bucket failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return { key, bytes: dump.length, sha256, at };
}

