-- The harness a thread runs its starting teammate on with Session.model, instead of its own
-- (threadRun). Only adds: an older API leaves it null, and its threads run on the teammate's own.
ALTER TABLE "Session" ADD COLUMN "harness" TEXT;
