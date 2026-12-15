-- AlterTable
ALTER TABLE "BillingSubscription" ADD COLUMN "includedAiPeriodStart" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "BillingTrial" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "emailHash" TEXT NOT NULL,
    "aiHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "endReason" TEXT,

    CONSTRAINT "BillingTrial_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BillingTrial_workspaceId_key" ON "BillingTrial"("workspaceId");

-- CreateIndex
CREATE INDEX "BillingTrial_organizationId_idx" ON "BillingTrial"("organizationId");

-- CreateIndex
CREATE INDEX "BillingTrial_userId_idx" ON "BillingTrial"("userId");

-- CreateIndex
CREATE INDEX "BillingTrial_emailHash_idx" ON "BillingTrial"("emailHash");

-- CreateIndex
CREATE INDEX "BillingTrial_aiHash_idx" ON "BillingTrial"("aiHash");
