-- Project chats (docs/project-chat.md): a member's chat of a project, one per member and project,
-- why its inbox is held, and the wake-ups that went in one prompt.
ALTER TABLE "Session"
  ADD COLUMN "chatOfProjectId" TEXT,
  ADD COLUMN "chatPause" TEXT;

ALTER TABLE "Wakeup" ADD COLUMN "batchId" TEXT;

CREATE UNIQUE INDEX "Session_chatOfProjectId_startedByMemberId_key" ON "Session"("chatOfProjectId", "startedByMemberId");
CREATE INDEX "Wakeup_batchId_idx" ON "Wakeup"("batchId");

ALTER TABLE "Session" ADD CONSTRAINT "Session_chatOfProjectId_fkey" FOREIGN KEY ("chatOfProjectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;
