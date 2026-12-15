-- The choices card a thread ends on, noted as its events are stored (src/choices-waiting.ts), so
-- that what waits on a person no longer searches every idle thread's events. Only adds. Existing
-- threads keep "choicesThrough" null: their card is looked for in their events, as older APIs
-- do, and noted then. New ones start at 0, true from their first event; one an older API writes
-- to during the rollout moves its lastSeq past it, and is looked up the same way.
ALTER TABLE "Session" ADD COLUMN "choicesSeq" INTEGER;
ALTER TABLE "Session" ADD COLUMN "choicesThrough" INTEGER;
ALTER TABLE "Session" ALTER COLUMN "choicesThrough" SET DEFAULT 0;
