-- The model Claude Code ran on an account when Brigade asked for none (src/usage.ts). Only adds.
ALTER TABLE "Account" ADD COLUMN "defaultModel" TEXT;
