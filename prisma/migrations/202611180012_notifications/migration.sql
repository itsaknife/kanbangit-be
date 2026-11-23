ALTER TABLE "Notification" ALTER COLUMN "issueId" DROP NOT NULL,
  ALTER COLUMN "commentId" DROP NOT NULL,
  ADD COLUMN "eventKey" TEXT,
  ADD COLUMN "title" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "message" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "inApp" BOOLEAN NOT NULL DEFAULT true;
CREATE UNIQUE INDEX "Notification_eventKey_key" ON "Notification"("eventKey");
-- Preserve the M4 mention ledger and history; no retroactive emails for old mentions.
UPDATE "Notification" SET "eventKey" = 'mention:' || "commentId" || ':' || "userId"
WHERE "type" = 'MENTION' AND "commentId" IS NOT NULL;

CREATE TABLE "NotificationPreference" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "projectId" TEXT NOT NULL REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "assignment" BOOLEAN NOT NULL DEFAULT true,
  "mention" BOOLEAN NOT NULL DEFAULT true,
  "status" BOOLEAN NOT NULL DEFAULT true,
  "deadline" BOOLEAN NOT NULL DEFAULT true,
  "emailAssignment" BOOLEAN NOT NULL DEFAULT true,
  "emailMention" BOOLEAN NOT NULL DEFAULT true,
  "emailStatus" BOOLEAN NOT NULL DEFAULT true,
  "emailDeadline" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "NotificationPreference_userId_projectId_key"
  ON "NotificationPreference"("userId", "projectId");

CREATE TABLE "NotificationEmailOutbox" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "notificationId" TEXT NOT NULL REFERENCES "Notification"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "leaseUntil" TIMESTAMP(3),
  "leaseToken" TEXT,
  "lastError" TEXT,
  "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "NotificationEmailOutbox_notificationId_key" ON "NotificationEmailOutbox"("notificationId");
CREATE INDEX "NotificationEmailOutbox_status_nextAttemptAt_idx" ON "NotificationEmailOutbox"("status", "nextAttemptAt");
