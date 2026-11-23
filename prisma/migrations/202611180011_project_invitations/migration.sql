BEGIN;
CREATE TYPE "ProjectInvitationStatus" AS ENUM ('PENDING', 'ACCEPTED', 'EXPIRED', 'REVOKED');
CREATE TABLE "ProjectInvitation" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "projectId" TEXT NOT NULL REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "email" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "status" "ProjectInvitationStatus" NOT NULL DEFAULT 'PENDING',
  "invitedById" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "acceptedById" TEXT REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "acceptedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ProjectInvitation_token_hash" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "ProjectInvitation_expiry" CHECK ("expiresAt" > "createdAt")
);
CREATE UNIQUE INDEX "ProjectInvitation_tokenHash_key" ON "ProjectInvitation"("tokenHash");
-- Case-insensitive duplicate prevention; acceptance still requires exact verified email.
CREATE UNIQUE INDEX "ProjectInvitation_pending_email_key"
  ON "ProjectInvitation"("projectId", lower("email")) WHERE "status" = 'PENDING';
CREATE INDEX "ProjectInvitation_projectId_status_expiresAt_idx"
  ON "ProjectInvitation"("projectId", "status", "expiresAt");
COMMIT;
