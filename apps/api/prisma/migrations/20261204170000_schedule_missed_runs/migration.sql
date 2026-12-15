-- AlterTable
ALTER TABLE "Schedule" ADD COLUMN "missedAt" TIMESTAMP(3),
ADD COLUMN "missedComputerId" TEXT;
