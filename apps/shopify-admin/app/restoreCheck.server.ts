import { spawn } from "node:child_process";
import { compareFingerprints, type Fingerprint } from "@zei-ops/ledger-postgres";
import { fingerprintOf, pgEnv } from "./dump.server";

/**
 * The restore test (build step 5b): restores a nightly dump into a fresh,
 * empty database and checks every table against the fingerprint taken when
 * the dump was made. Never point it at the live database.
 */
export async function restoreCheck(opts: { dumpFile: string; expected: Fingerprint; targetUrl: string }) {
  const env = pgEnv(opts.targetUrl);
  await new Promise<void>((resolve, reject) => {
    const p = spawn("pg_restore", ["--no-owner", "--no-privileges", "--exit-on-error", "--dbname", env.PGDATABASE!, opts.dumpFile], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, ...env },
    });
    let err = "";
    p.stderr.on("data", (b: Buffer) => (err += b.toString()));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`pg_restore exited ${code}: ${err.split(env.PGPASSWORD || "\u0000").join("***").slice(0, 500)}`))));
  });
  const actual = await fingerprintOf(opts.targetUrl);
  const differences = compareFingerprints(opts.expected, actual);
  return { ok: differences.length === 0, tables: Object.keys(actual).length, rows: Object.values(actual).reduce((n, t) => n + t.rows, 0), differences };
}
