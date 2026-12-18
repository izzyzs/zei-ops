import { sqliteSql, type Sql } from "@zei-ops/ledger-postgres";
import { REQUEST_FORM_SCHEMA } from "./schema";

/** An in-memory SQLite database with the request form's tables. */
export async function requestFormSql(): Promise<Sql> {
  const sql = sqliteSql();
  for (const s of REQUEST_FORM_SCHEMA) await sql.run(s);
  return sql;
}
