CREATE TABLE "AssistantAction" (
 id TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES "User"(id) ON DELETE CASCADE,
 "projectId" TEXT NOT NULL REFERENCES "Repository"(id) ON DELETE CASCADE,
 tool TEXT NOT NULL, payload JSONB NOT NULL, state TEXT NOT NULL DEFAULT 'PENDING', result JSONB,
 "expiresAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "AssistantAction_scope_idx" ON "AssistantAction"("userId","projectId");
