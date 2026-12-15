-- Where a thread's events were when its own harness and model were picked (saveThreadRun). Only adds.
ALTER TABLE "Session" ADD COLUMN "runSeq" INTEGER;
