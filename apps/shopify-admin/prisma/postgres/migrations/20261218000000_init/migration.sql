-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "isOnline" BOOLEAN NOT NULL DEFAULT false,
    "scope" TEXT,
    "expires" TIMESTAMP(3),
    "accessToken" TEXT NOT NULL,
    "userId" BIGINT,
    "firstName" TEXT,
    "lastName" TEXT,
    "email" TEXT,
    "accountOwner" BOOLEAN NOT NULL DEFAULT false,
    "locale" TEXT,
    "collaborator" BOOLEAN DEFAULT false,
    "emailVerified" BOOLEAN DEFAULT false,
    "refreshToken" TEXT,
    "refreshTokenExpires" TIMESTAMP(3),

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "key" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "lotHandle" TEXT NOT NULL,
    "delta" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "unitCost" TEXT,
    "dateReceived" TEXT,
    "enteredBy" TEXT,
    "note" TEXT,
    "changeFromQuantity" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "ledger_event" (
    "shop" TEXT NOT NULL,
    "event_key" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "item_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL,

    CONSTRAINT "ledger_event_pkey" PRIMARY KEY ("shop","event_key")
);

-- CreateTable
CREATE TABLE "ledger_product" (
    "shop" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "unlotted" INTEGER NOT NULL,
    "cost_written" TEXT,
    "version" INTEGER NOT NULL,

    CONSTRAINT "ledger_product_pkey" PRIMARY KEY ("shop","item_id")
);

-- CreateTable
CREATE TABLE "lot_balance" (
    "shop" TEXT NOT NULL,
    "lot_handle" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "received" INTEGER NOT NULL,
    "left_qty" INTEGER NOT NULL,
    "unit_cost" TEXT,
    "cost_basis" TEXT NOT NULL,
    "date_received" TEXT NOT NULL,
    "opening" INTEGER NOT NULL,
    "seq" INTEGER NOT NULL,

    CONSTRAINT "lot_balance_pkey" PRIMARY KEY ("shop","lot_handle")
);

-- CreateTable
CREATE TABLE "ledger_move" (
    "shop" TEXT NOT NULL,
    "move_key" TEXT NOT NULL,
    "event_key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "lot_handle" TEXT,
    "quantity" INTEGER NOT NULL,
    "unit_cost" TEXT,
    "revenue" TEXT,
    "estimated" INTEGER NOT NULL,
    "reason" TEXT,
    "at" TEXT NOT NULL,

    CONSTRAINT "ledger_move_pkey" PRIMARY KEY ("shop","move_key")
);

-- CreateTable
CREATE TABLE "ledger_recost" (
    "shop" TEXT NOT NULL,
    "event_key" TEXT NOT NULL,
    "lot_handle" TEXT NOT NULL,
    "old_cost" TEXT,
    "new_cost" TEXT NOT NULL,
    "at" TEXT NOT NULL,

    CONSTRAINT "ledger_recost_pkey" PRIMARY KEY ("shop","event_key")
);

-- CreateTable
CREATE TABLE "sync_state" (
    "shop" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "bookmark" TEXT,
    "started_at" TEXT NOT NULL,

    CONSTRAINT "sync_state_pkey" PRIMARY KEY ("shop","source")
);

-- CreateTable
CREATE TABLE "check_run" (
    "shop" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "started_at" TEXT NOT NULL,
    "finished_at" TEXT,
    "products" INTEGER NOT NULL,
    "mismatches" INTEGER NOT NULL,
    "units_booked" INTEGER NOT NULL,
    "error" TEXT,

    CONSTRAINT "check_run_pkey" PRIMARY KEY ("shop","run_id")
);

-- CreateIndex
CREATE INDEX "LedgerEntry_shop_status_idx" ON "LedgerEntry"("shop", "status");

-- CreateIndex
CREATE INDEX "ledger_event_seq" ON "ledger_event"("shop", "seq");

-- CreateIndex
CREATE INDEX "lot_balance_item" ON "lot_balance"("shop", "item_id");

-- CreateIndex
CREATE INDEX "ledger_move_event" ON "ledger_move"("shop", "event_key");

-- CreateIndex
CREATE INDEX "ledger_move_lot" ON "ledger_move"("shop", "lot_handle");

-- CreateIndex
CREATE INDEX "ledger_move_at" ON "ledger_move"("shop", "at");

