-- Shared browser profiles on cloud computers: BrowserProfile, BrowserProfileGrant,
-- BrowserProfileBackup, and optional defaultBrowserProfileId / browserProfileId columns.
-- Only adds, so the API before it keeps working.

CREATE TABLE IF NOT EXISTS "BrowserProfile" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "notes" TEXT,
    "access" TEXT NOT NULL DEFAULT 'selected',
    "oneThreadAtATime" BOOLEAN NOT NULL DEFAULT false,
    "createdByMemberId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BrowserProfile_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "BrowserProfileGrant" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "teammateId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrowserProfileGrant_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "BrowserProfileBackup" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "computerId" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "takenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BrowserProfileBackup_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "Teammate" ADD COLUMN IF NOT EXISTS "defaultBrowserProfileId" TEXT;
ALTER TABLE "Session" ADD COLUMN IF NOT EXISTS "browserProfileId" TEXT;
ALTER TABLE "Session" ADD COLUMN IF NOT EXISTS "browserPrivate" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "BrowserProfile_workspaceId_idx" ON "BrowserProfile"("workspaceId");
CREATE UNIQUE INDEX IF NOT EXISTS "BrowserProfileGrant_profileId_teammateId_key" ON "BrowserProfileGrant"("profileId", "teammateId");
CREATE INDEX IF NOT EXISTS "BrowserProfileGrant_workspaceId_idx" ON "BrowserProfileGrant"("workspaceId");
CREATE INDEX IF NOT EXISTS "BrowserProfileGrant_teammateId_idx" ON "BrowserProfileGrant"("teammateId");
CREATE UNIQUE INDEX IF NOT EXISTS "BrowserProfileBackup_profileId_key" ON "BrowserProfileBackup"("profileId");
CREATE INDEX IF NOT EXISTS "BrowserProfileBackup_workspaceId_idx" ON "BrowserProfileBackup"("workspaceId");

ALTER TABLE "BrowserProfile" ADD CONSTRAINT "BrowserProfile_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BrowserProfileGrant" ADD CONSTRAINT "BrowserProfileGrant_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BrowserProfileGrant" ADD CONSTRAINT "BrowserProfileGrant_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "BrowserProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BrowserProfileGrant" ADD CONSTRAINT "BrowserProfileGrant_teammateId_fkey" FOREIGN KEY ("teammateId") REFERENCES "Teammate"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BrowserProfileBackup" ADD CONSTRAINT "BrowserProfileBackup_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BrowserProfileBackup" ADD CONSTRAINT "BrowserProfileBackup_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "BrowserProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Teammate" ADD CONSTRAINT "Teammate_defaultBrowserProfileId_fkey" FOREIGN KEY ("defaultBrowserProfileId") REFERENCES "BrowserProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Session" ADD CONSTRAINT "Session_browserProfileId_fkey" FOREIGN KEY ("browserProfileId") REFERENCES "BrowserProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
