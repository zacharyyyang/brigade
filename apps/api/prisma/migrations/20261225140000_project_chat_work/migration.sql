-- An administrative hold is independent of each lead's Stop / Resume state.
ALTER TABLE "Workspace" ADD COLUMN "projectChatsPaused" BOOLEAN NOT NULL DEFAULT false;
-- Scoped to the current parent chat. Cleared on release.
ALTER TABLE "Session" ADD COLUMN "chatWork" JSONB;
