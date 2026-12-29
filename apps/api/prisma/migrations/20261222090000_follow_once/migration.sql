-- Following a thread at the top ends with the first turn end heard, unless asked to go on (keep).
-- Follows made before are not kept: each hears one more turn end, then ends.
ALTER TABLE "ThreadFollow"
  ADD COLUMN "keep" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "endedAt" TIMESTAMP(3);
