-- What a thread waits on outside Brigade (a Multica issue), as that system last reported it.
ALTER TABLE "Session" ADD COLUMN "external" JSONB;