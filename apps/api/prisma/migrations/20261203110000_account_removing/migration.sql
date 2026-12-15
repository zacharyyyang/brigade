-- An account whose removal is under way (Change address): a sign-in ending meanwhile does not mark
-- it ready, whatever its computer said. Only adds, so the API before it keeps working.
ALTER TABLE "Account" ADD COLUMN IF NOT EXISTS "removingAt" TIMESTAMP(3);
