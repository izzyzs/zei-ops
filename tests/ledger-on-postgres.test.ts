import { afterAll, describe, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { LEDGER_SCHEMA } from "../packages/ledger-postgres/src/schema";
import { ledgerSuite } from "../packages/ledger-postgres/src/testing/ledgerSuite";
import { prismaSql } from "../apps/shopify-admin/app/prismaSql.server";

/**
 * The SQL ledger tests on real Postgres, through the same Prisma code the
 * hosted app uses. Runs only when ZEI_OPS_TEST_PG_URL names a throwaway
 * database and the Prisma client was generated from prisma/postgres (CI does
 * both). Each fresh ledger gets its own schema.
 */
const url = process.env.ZEI_OPS_TEST_PG_URL;

if (!url) {
  describe.skip("the ledger on Postgres (set ZEI_OPS_TEST_PG_URL)", () => it("skipped", () => {}));
} else {
  const clients: PrismaClient[] = [];
  let n = 0;
  const run = `t${Date.now().toString(36)}`;
  afterAll(async () => {
    for (const c of clients) await c.$disconnect();
  });
  ledgerSuite("Postgres", async () => {
    const schema = `${run}_${++n}`;
    const admin = new PrismaClient({ datasourceUrl: url });
    clients.push(admin);
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const sep = url.includes("?") ? "&" : "?";
    const client = new PrismaClient({ datasourceUrl: `${url}${sep}schema=${schema}` });
    clients.push(client);
    for (const statement of LEDGER_SCHEMA) await client.$executeRawUnsafe(statement);
    return prismaSql(client, true);
  });
}
