-- CreateTable
CREATE TABLE "ProjectChatTask" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "threadId" TEXT,
    "state" TEXT NOT NULL DEFAULT 'queued',
    "priority" TEXT NOT NULL DEFAULT 'normal',
    "version" INTEGER NOT NULL DEFAULT 1,
    "work" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectChatTask_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProjectChatTask_threadId_key" ON "ProjectChatTask"("threadId");

-- CreateIndex
CREATE INDEX "ProjectChatTask_chatId_state_createdAt_idx" ON "ProjectChatTask"("chatId", "state", "createdAt");

-- AddForeignKey
ALTER TABLE "ProjectChatTask" ADD CONSTRAINT "ProjectChatTask_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectChatTask" ADD CONSTRAINT "ProjectChatTask_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectChatTask" ADD CONSTRAINT "ProjectChatTask_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "Session"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- A lead can work on one task itself while its workers run concurrently.
CREATE UNIQUE INDEX "ProjectChatTask_one_active" ON "ProjectChatTask" ("chatId") WHERE state = 'active';

-- Import existing briefs without inventing a verified outcome from a worker report.
INSERT INTO "ProjectChatTask" ("id", "organizationId", "workspaceId", "chatId", "threadId", "state", "work", "createdAt", "updatedAt")
SELECT child.id, child."organizationId", child."workspaceId", lead.id, child.id,
       CASE WHEN child."chatWork"->>'result' IS NOT NULL THEN 'done' ELSE 'delegated' END,
       child."chatWork", child."createdAt", child."updatedAt"
FROM "Session" child JOIN "Session" lead ON child."parentId" = lead.id
WHERE lead."chatOfProjectId" IS NOT NULL AND child.origin = 'child'
  AND child."chatWork"->>'chatId' = lead.id;
