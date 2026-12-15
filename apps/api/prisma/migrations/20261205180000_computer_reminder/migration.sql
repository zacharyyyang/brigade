-- AlterTable
ALTER TABLE "Member" ADD COLUMN "computerReminderAt" TIMESTAMP(3),
ADD COLUMN "computerRemindedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Member_computerReminderAt_idx" ON "Member"("computerReminderAt");
