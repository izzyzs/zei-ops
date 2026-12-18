/**
 * Restore test from the command line (see app/restoreCheck.server.ts):
 *   npx vite-node scripts/restore-check.ts -- <file.dump> <file.json> <empty database url>
 * The .json is the fingerprint the nightly dump uploaded beside the dump.
 * Exits 1 if anything differs.
 */
import { readFileSync } from "node:fs";
import { restoreCheck } from "../app/restoreCheck.server";

const [dumpFile, fingerprintFile, targetUrl] = process.argv.slice(2).filter((a) => a !== "--");
if (!dumpFile || !fingerprintFile || !targetUrl) {
  console.error("usage: restore-check <file.dump> <file.json> <empty database url>");
  process.exit(2);
}
const meta = JSON.parse(readFileSync(fingerprintFile, "utf8"));
const r = await restoreCheck({ dumpFile, expected: meta.fingerprint, targetUrl });
console.log(JSON.stringify({ dump: meta.dump, at: meta.at, ...r }, null, 2));
process.exit(r.ok ? 0 : 1);
