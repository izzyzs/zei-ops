// Writes prisma/postgres/schema.prisma from prisma/schema.prisma: the same
// models, with Postgres as the database (the hosted app). Local runs keep
// SQLite. `--check` fails if the Postgres copy is out of date (CI).
//
// After changing a model: run `npm run prisma:postgres -w @zei-ops/shopify-admin`,
// add the SQLite migration as usual, and add the matching Postgres migration with
//   npx prisma migrate diff --from-migrations prisma/postgres/migrations \
//     --to-schema-datamodel prisma/postgres/schema.prisma \
//     --shadow-database-url <throwaway postgres url> --script
// saved under prisma/postgres/migrations/<timestamp>_<name>/migration.sql.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "schema.prisma"), "utf8");
const datasource = /datasource db \{[^}]*\}/;
if (!datasource.test(source)) throw new Error("No datasource block in schema.prisma");
const postgres =
  "// Generated from ../schema.prisma by ../postgres-schema.mjs. Do not edit by hand.\n\n" +
  source.replace(datasource, 'datasource db {\n  provider = "postgresql"\n  url       = env("DATABASE_URL")\n  directUrl = env("DIRECT_DATABASE_URL")\n}');
const target = join(here, "postgres", "schema.prisma");

if (process.argv.includes("--check")) {
  const current = readFileSync(target, "utf8");
  if (current !== postgres) {
    console.error("prisma/postgres/schema.prisma is out of date: run npm run prisma:postgres");
    process.exit(1);
  }
} else {
  writeFileSync(target, postgres);
}
