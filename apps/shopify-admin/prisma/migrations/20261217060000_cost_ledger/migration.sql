-- The cost ledger's tables (build step 5a). The same statements as
-- packages/ledger-postgres/src/schema.ts; Postgres and SQLite both accept them.
ALTER TABLE "LedgerEntry" ADD COLUMN "unitCost" TEXT;
ALTER TABLE "LedgerEntry" ADD COLUMN "dateReceived" TEXT;

CREATE TABLE ledger_event (
    shop TEXT NOT NULL,
    event_key TEXT NOT NULL,
    seq INTEGER NOT NULL,
    item_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    PRIMARY KEY (shop, event_key)
  );

CREATE INDEX ledger_event_seq ON ledger_event (shop, seq);

CREATE TABLE ledger_product (
    shop TEXT NOT NULL,
    item_id TEXT NOT NULL,
    unlotted INTEGER NOT NULL,
    cost_written TEXT,
    version INTEGER NOT NULL,
    PRIMARY KEY (shop, item_id)
  );

CREATE TABLE lot_balance (
    shop TEXT NOT NULL,
    lot_handle TEXT NOT NULL,
    item_id TEXT NOT NULL,
    received INTEGER NOT NULL,
    left_qty INTEGER NOT NULL,
    unit_cost TEXT,
    cost_basis TEXT NOT NULL,
    date_received TEXT NOT NULL,
    opening INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (shop, lot_handle)
  );

CREATE INDEX lot_balance_item ON lot_balance (shop, item_id);

CREATE TABLE ledger_move (
    shop TEXT NOT NULL,
    move_key TEXT NOT NULL,
    event_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    item_id TEXT NOT NULL,
    lot_handle TEXT,
    quantity INTEGER NOT NULL,
    unit_cost TEXT,
    revenue TEXT,
    estimated INTEGER NOT NULL,
    reason TEXT,
    at TEXT NOT NULL,
    PRIMARY KEY (shop, move_key)
  );

CREATE INDEX ledger_move_event ON ledger_move (shop, event_key);

CREATE INDEX ledger_move_lot ON ledger_move (shop, lot_handle);

CREATE INDEX ledger_move_at ON ledger_move (shop, at);

CREATE TABLE ledger_recost (
    shop TEXT NOT NULL,
    event_key TEXT NOT NULL,
    lot_handle TEXT NOT NULL,
    old_cost TEXT,
    new_cost TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (shop, event_key)
  );

CREATE TABLE sync_state (
    shop TEXT NOT NULL,
    source TEXT NOT NULL,
    bookmark TEXT,
    started_at TEXT NOT NULL,
    PRIMARY KEY (shop, source)
  );

CREATE TABLE check_run (
    shop TEXT NOT NULL,
    run_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    products INTEGER NOT NULL,
    mismatches INTEGER NOT NULL,
    units_booked INTEGER NOT NULL,
    error TEXT,
    PRIMARY KEY (shop, run_id)
  );
