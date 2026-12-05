-- AlterTable
ALTER TABLE "arbitrage_opportunities" ADD COLUMN     "routeKey" VARCHAR(512);

-- CreateIndex
CREATE INDEX "arbitrage_opportunities_networkId_routeKey_status_idx" ON "arbitrage_opportunities"("networkId", "routeKey", "status");

