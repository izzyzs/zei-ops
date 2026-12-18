import { sqliteSql } from "./sqlite";
import { ledgerSuite } from "./testing/ledgerSuite";

ledgerSuite("SQLite", async () => sqliteSql());
