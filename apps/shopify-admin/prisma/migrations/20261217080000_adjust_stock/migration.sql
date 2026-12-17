-- Adjust stock (5a part 3): who saved a change, their note, and the
-- compare-and-swap count, so a retry sends the same request.
ALTER TABLE "LedgerEntry" ADD COLUMN "enteredBy" TEXT;
ALTER TABLE "LedgerEntry" ADD COLUMN "note" TEXT;
ALTER TABLE "LedgerEntry" ADD COLUMN "changeFromQuantity" INTEGER;
