ALTER TABLE "Issue"
ADD COLUMN "progress" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "Issue"
ADD CONSTRAINT "Issue_progress_range_check"
CHECK ("progress" BETWEEN 0 AND 100);
