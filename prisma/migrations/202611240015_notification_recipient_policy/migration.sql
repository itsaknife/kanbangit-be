-- Opt-in email for the four issue-notification groups. Leave in-app preferences and invitations untouched.
BEGIN;
ALTER TABLE "NotificationPreference"
  ALTER COLUMN "emailAssignment" SET DEFAULT false,
  ALTER COLUMN "emailMention" SET DEFAULT false,
  ALTER COLUMN "emailStatus" SET DEFAULT false,
  ALTER COLUMN "emailDeadline" SET DEFAULT false;
UPDATE "NotificationPreference" SET
  "emailAssignment" = false, "emailMention" = false,
  "emailStatus" = false, "emailDeadline" = false,
  "updatedAt" = CURRENT_TIMESTAMP;
-- Do not let old default-on jobs consume mail quota after the policy changes.
UPDATE "NotificationEmailOutbox" SET "status" = 'CANCELED', "leaseToken" = NULL,
  "leaseUntil" = NULL, "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" IN ('PENDING', 'PROCESSING') AND "notificationId" IN (
  SELECT id FROM "Notification" WHERE type IN ('ASSIGNMENT', 'MENTION', 'STATUS', 'DEADLINE')
);
COMMIT;
