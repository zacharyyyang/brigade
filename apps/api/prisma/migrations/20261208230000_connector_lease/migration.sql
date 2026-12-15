-- CreateTable
CREATE TABLE "ConnectorLease" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "until" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConnectorLease_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ConnectorLease_workspaceId_idx" ON "ConnectorLease"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "ConnectorLease_key_key" ON "ConnectorLease"("key");

-- CreateIndex
CREATE INDEX "ConnectorLease_connectionId_idx" ON "ConnectorLease"("connectionId");

-- AddForeignKey
ALTER TABLE "ConnectorLease" ADD CONSTRAINT "ConnectorLease_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConnectorLease" ADD CONSTRAINT "ConnectorLease_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "Connection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
