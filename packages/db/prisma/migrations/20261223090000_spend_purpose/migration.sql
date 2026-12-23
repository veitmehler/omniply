-- What each measured amount was for (apps/api/src/lib/cost-scope.ts). All four columns are optional, so the rows
-- measured before this day stay as they are (kind NULL) and every existing reader keeps its sums.
ALTER TABLE "provider_spend" ADD COLUMN "kind" TEXT;
ALTER TABLE "provider_spend" ADD COLUMN "refId" TEXT;
ALTER TABLE "provider_spend" ADD COLUMN "part" TEXT;
ALTER TABLE "provider_spend" ADD COLUMN "userId" TEXT;

CREATE INDEX "provider_spend_kind_refId_idx" ON "provider_spend"("kind", "refId");
CREATE INDEX "provider_spend_userId_at_idx" ON "provider_spend"("userId", "at");
