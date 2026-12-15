-- An app's public link (docs/apps.md, Public links): the read operations anyone with the link may
-- call, as the sharer picked them, and the app's files then. Only adds: older APIs neither read
-- nor write them, and an app's link they made has none, so its page calls nothing.
ALTER TABLE "LibraryShare" ADD COLUMN "appOperations" JSONB;
ALTER TABLE "LibraryShare" ADD COLUMN "appRevision" TEXT;
