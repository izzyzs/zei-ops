-- CreateTable
CREATE TABLE "OpeningRun" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "data" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpeningRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OpeningRun_shop_createdAt_idx" ON "OpeningRun"("shop", "createdAt");

