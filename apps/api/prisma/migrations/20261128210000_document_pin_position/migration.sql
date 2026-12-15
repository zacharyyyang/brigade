-- Pinned library files take their place among the pinned threads and lists, where the member
-- drags them (src/routes/threads.ts, PUT /pins/order). Only adds: older APIs neither read nor
-- write it.
ALTER TABLE "DocumentPin" ADD COLUMN "position" INTEGER NOT NULL DEFAULT 0;

-- The files already pinned stay below each member's pinned threads and lists, where the sidebar
-- showed them, in the order they were pinned.
UPDATE "DocumentPin" AS d
SET "position" = s.base + s.rank
FROM (
  SELECT
    dp."memberId",
    dp."documentId",
    ROW_NUMBER() OVER (PARTITION BY dp."memberId" ORDER BY dp."pinnedAt", dp."documentId") AS rank,
    GREATEST(
      COALESCE((SELECT MAX(t."position") FROM "ThreadPin" t WHERE t."memberId" = dp."memberId"), -1),
      COALESCE((SELECT MAX(l."position") FROM "ListPin" l WHERE l."memberId" = dp."memberId"), -1)
    ) AS base
  FROM "DocumentPin" dp
) AS s
WHERE d."memberId" = s."memberId" AND d."documentId" = s."documentId";
