import { afterAll, describe, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { REQUEST_FORM_SCHEMA } from "../packages/request-form/src/schema";
import { requestFormSuite } from "../packages/request-form/src/testing/suite";
import { prismaSql } from "../apps/shopify-admin/app/prismaSql.server";

/**
 * The request form's database tests on real Postgres, through the same Prisma
 * code the hosted app uses (see ledger-on-postgres.test.ts). Each fresh
 * database gets its own schema.
 */
const url = process.env.ZEI_OPS_TEST_PG_URL;

if (!url) {
  describe.skip("the request form on Postgres (set ZEI_OPS_TEST_PG_URL)", () => it("skipped", () => {}));
} else {
  const clients: PrismaClient[] = [];
  let n = 0;
  const run = `rf${Date.now().toString(36)}`;
  afterAll(async () => {
    for (const c of clients) await c.$disconnect();
  });
  requestFormSuite("Postgres", async () => {
    const schema = `${run}_${++n}`;
    const admin = new PrismaClient({ datasourceUrl: url });
    clients.push(admin);
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const sep = url.includes("?") ? "&" : "?";
    const client = new PrismaClient({ datasourceUrl: `${url}${sep}schema=${schema}` });
    clients.push(client);
    for (const statement of REQUEST_FORM_SCHEMA) await client.$executeRawUnsafe(statement);
    return prismaSql(client, true);
  });
}
