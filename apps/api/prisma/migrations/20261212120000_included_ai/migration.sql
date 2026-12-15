-- AI included (src/included-ai.ts): only adds.
-- AlterTable
ALTER TABLE "Account" ADD COLUMN "included" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "IncludedAiPeriod" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "start" TIMESTAMP(3) NOT NULL,
    "end" TIMESTAMP(3) NOT NULL,
    "creditMicros" INTEGER NOT NULL,
    "spentMicros" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IncludedAiPeriod_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IncludedAiCall" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "periodId" TEXT NOT NULL,
    "computerId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "generationId" TEXT,
    "reservedMicros" INTEGER NOT NULL,
    "costMicros" INTEGER,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "IncludedAiCall_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IncludedAiPeriod_workspaceId_start_key" ON "IncludedAiPeriod"("workspaceId", "start");

-- CreateIndex
CREATE INDEX "IncludedAiCall_periodId_settledAt_idx" ON "IncludedAiCall"("periodId", "settledAt");

-- CreateIndex
CREATE INDEX "IncludedAiCall_workspaceId_createdAt_idx" ON "IncludedAiCall"("workspaceId", "createdAt");

-- AddForeignKey
ALTER TABLE "IncludedAiPeriod" ADD CONSTRAINT "IncludedAiPeriod_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncludedAiCall" ADD CONSTRAINT "IncludedAiCall_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncludedAiCall" ADD CONSTRAINT "IncludedAiCall_periodId_fkey" FOREIGN KEY ("periodId") REFERENCES "IncludedAiPeriod"("id") ON DELETE CASCADE ON UPDATE CASCADE;
