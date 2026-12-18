import type { Sql } from "./sqlLedger";

/**
 * A fingerprint of every table in the database's current schema: its row
 * count and a hash of its rows. The nightly dump records the fingerprint of
 * the same snapshot it dumps; the restore test restores that dump into a
 * fresh database and checks it gets the same fingerprint (build step 5b,
 * "Restore test"). Postgres only.
 *
 * Rows are hashed one by one as text and the hashes sorted, so the result
 * doesn't depend on row order or physical layout. Call `fingerprintSettings`
 * first in the same session so dates print the same on both sides.
 */

export type Fingerprint = Record<string, { rows: number; md5: string }>;

/** Session settings that fix how values print as text. */
export const FINGERPRINT_SETTINGS = ["SET TimeZone = 'UTC'", "SET DateStyle = 'ISO, YMD'", "SET IntervalStyle = 'postgres'", "SET extra_float_digits = 1"];

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

export async function databaseFingerprint(sql: Sql): Promise<Fingerprint> {
  const tables = await sql.all<{ name: string }>(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name",
  );
  const out: Fingerprint = {};
  for (const { name } of tables) {
    const [r] = await sql.all<{ rows: number | string; md5: string | null }>(
      `SELECT count(*) AS rows, md5(coalesce(string_agg(h, '' ORDER BY h), '')) AS md5 FROM (SELECT md5(t::text) AS h FROM ${ident(name)} t) x`,
    );
    out[name] = { rows: Number(r!.rows), md5: r!.md5 ?? "" };
  }
  return out;
}

/** The tables whose fingerprints differ, with both sides. Empty when they match. */
export function compareFingerprints(expected: Fingerprint, actual: Fingerprint): { table: string; expected?: Fingerprint[string]; actual?: Fingerprint[string] }[] {
  const names = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
  return names
    .filter((n) => expected[n]?.rows !== actual[n]?.rows || expected[n]?.md5 !== actual[n]?.md5)
    .map((n) => ({ table: n, expected: expected[n], actual: actual[n] }));
}
