CREATE TABLE "AssistantHistoryPreference" (
  "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "projectId" TEXT NOT NULL REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "retentionDays" INTEGER NOT NULL DEFAULT 30 CHECK ("retentionDays" IN (7, 14, 30)),
  CONSTRAINT "AssistantHistoryPreference_pkey" PRIMARY KEY ("userId", "projectId")
);
CREATE INDEX "AssistantHistoryPreference_projectId_idx" ON "AssistantHistoryPreference"("projectId");

-- Only live conversations adopt inactivity-based retention; never revive expired history.
UPDATE "AssistantConversation"
SET "expiresAt" = "updatedAt" + INTERVAL '30 days'
WHERE "expiresAt" > NOW();
