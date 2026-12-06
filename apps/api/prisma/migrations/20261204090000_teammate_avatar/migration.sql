-- A teammate's avatar: an emoji it shows instead of the pebble its id draws. Only adds, so the
-- API before it keeps working.
ALTER TABLE "Teammate" ADD COLUMN "avatar" TEXT;