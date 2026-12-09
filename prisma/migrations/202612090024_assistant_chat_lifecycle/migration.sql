ALTER TABLE "Repository" ADD COLUMN "aiAssistantEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "AssistantAction" ADD COLUMN "chatRequestId" TEXT;
CREATE INDEX "AssistantAction_chatRequestId_idx" ON "AssistantAction"("chatRequestId");
CREATE TABLE "AssistantChatRequest" (
 id TEXT PRIMARY KEY,
 "userId" TEXT NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
 "projectId" TEXT NOT NULL REFERENCES "Repository"(id) ON DELETE CASCADE ON UPDATE CASCADE,
 "conversationId" TEXT,
 state TEXT NOT NULL CHECK (state IN ('PENDING','COMPLETE','CANCELED','FAILED')),
 "expiresAt" TIMESTAMPTZ(3) NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()
);
CREATE INDEX "AssistantChatRequest_expiry_idx" ON "AssistantChatRequest"("expiresAt");
CREATE INDEX "AssistantChatRequest_scope_idx" ON "AssistantChatRequest"("userId","projectId");
DELETE FROM "AssistantMessage" WHERE state='FAILED';
