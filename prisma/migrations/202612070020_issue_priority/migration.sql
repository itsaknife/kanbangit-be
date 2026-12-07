-- Enum order defines priority ordering for PostgreSQL ORDER BY.
CREATE TYPE "IssuePriority" AS ENUM ('low', 'normal', 'high', 'urgent', 'immediate');
ALTER TABLE "Issue" ADD COLUMN "priority" "IssuePriority" NOT NULL DEFAULT 'normal';
CREATE INDEX "Issue_projectId_priority_createdAt_id_idx" ON "Issue"("projectId", "priority" DESC, "createdAt" DESC, "id");
