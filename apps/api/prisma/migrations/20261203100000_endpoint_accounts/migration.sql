-- OpenAI-compatible endpoints (an address and an API key Pi runs on, pi_harness feature): only
-- adds, so the API before it keeps working.
ALTER TYPE "Harness" ADD VALUE IF NOT EXISTS 'endpoint';
ALTER TABLE "Account" ADD COLUMN IF NOT EXISTS "endpoint" JSONB;
