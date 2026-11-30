BEGIN;

ALTER TABLE "NotificationPreference" ADD COLUMN "retentionDays" INTEGER;
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_retentionDays_check"
  CHECK ("retentionDays" IS NULL OR "retentionDays" IN (7, 14, 30, 90));
CREATE INDEX "NotificationPreference_retention_enabled_idx" ON "NotificationPreference"("id")
  WHERE "retentionDays" IS NOT NULL;

CREATE TABLE "NotificationReceipt" (
  "eventHash" CHAR(64) NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "projectId" TEXT NOT NULL REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "NotificationReceipt_userId_projectId_idx" ON "NotificationReceipt"("userId", "projectId");
CREATE INDEX "NotificationReceipt_projectId_idx" ON "NotificationReceipt"("projectId");
CREATE INDEX "Notification_userId_projectId_createdAt_idx" ON "Notification"("userId", "projectId", "createdAt");

COMMIT;
