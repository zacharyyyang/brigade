ALTER TABLE "IncludedAiCall"
  ADD COLUMN "settlement" TEXT,
  ADD COLUMN "providerCostMicros" BIGINT,
  ADD COLUMN "upstreamStatus" INTEGER;
ALTER TABLE "IncludedAiPeriod" ADD COLUMN "blockedAt" TIMESTAMP(3);
