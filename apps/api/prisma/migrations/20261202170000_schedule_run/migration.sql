-- A routine's own model and effort for its runs: null keeps the teammate's own and the harness's default.
ALTER TABLE "Schedule" ADD COLUMN "harness" TEXT;
ALTER TABLE "Schedule" ADD COLUMN "model" TEXT;
ALTER TABLE "Schedule" ADD COLUMN "effort" TEXT;
