ALTER TABLE "Issue"
DROP CONSTRAINT IF EXISTS "Issue_progress_range_check";

ALTER TABLE "Issue"
ADD CONSTRAINT "Issue_progress_range_check"
CHECK ("progress" BETWEEN 0 AND 100);
