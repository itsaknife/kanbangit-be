-- Additive only: existing issues remain visible; no historical data is removed.
ALTER TABLE "Issue" ADD COLUMN "deletedAt" TIMESTAMP(3);
CREATE INDEX "Issue_projectId_deletedAt_idx" ON "Issue"("projectId", "deletedAt");
