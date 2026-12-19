ALTER TABLE "AuthIdentity"
  ADD COLUMN "refreshToken" TEXT,
  ADD COLUMN "accessTokenExpiresAt" TIMESTAMP(3),
  ADD COLUMN "refreshTokenExpiresAt" TIMESTAMP(3),
  ADD COLUMN "needsReauth" BOOLEAN NOT NULL DEFAULT false;
