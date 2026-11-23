BEGIN;

CREATE TABLE "Team" (
  "id" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Team_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "TeamMember" (
  "id" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "repositoryMemberId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TeamMember_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Team_id_projectId_key" ON "Team"("id", "projectId");
CREATE UNIQUE INDEX "Team_projectId_name_key" ON "Team"("projectId", "name");
CREATE UNIQUE INDEX "TeamMember_teamId_repositoryMemberId_key" ON "TeamMember"("teamId", "repositoryMemberId");
CREATE INDEX "TeamMember_repositoryMemberId_projectId_idx" ON "TeamMember"("repositoryMemberId", "projectId");

ALTER TABLE "Team" ADD CONSTRAINT "Team_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TeamMember" ADD CONSTRAINT "TeamMember_teamId_projectId_fkey"
  FOREIGN KEY ("teamId", "projectId") REFERENCES "Team"("id", "projectId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TeamMember" ADD CONSTRAINT "TeamMember_repositoryMemberId_projectId_fkey"
  FOREIGN KEY ("repositoryMemberId", "projectId") REFERENCES "RepositoryMember"("id", "projectId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Issue" ADD COLUMN "teamId" TEXT;
CREATE INDEX "Issue_projectId_teamId_idx" ON "Issue"("projectId", "teamId");
ALTER TABLE "Issue" ADD CONSTRAINT "Issue_teamId_fkey"
  FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The nullable single-column FK preserves projectId when a Team is deleted.
-- Constraint triggers enforce the project boundary in both directions as well.
CREATE FUNCTION "enforce_issue_team_project"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."teamId" IS NOT NULL THEN
    PERFORM 1 FROM "Team" WHERE "id" = NEW."teamId" AND "projectId" = NEW."projectId" FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Team phải thuộc cùng Project với Issue'
        USING ERRCODE = '23503', CONSTRAINT = 'Issue_team_project_check';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER "Issue_team_project_check"
  AFTER INSERT OR UPDATE OF "teamId", "projectId" ON "Issue"
  FOR EACH ROW EXECUTE FUNCTION "enforce_issue_team_project"();

CREATE FUNCTION "enforce_team_issue_project"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Issue" WHERE "teamId" = NEW."id" AND "projectId" <> NEW."projectId") THEN
    RAISE EXCEPTION 'Không thể chuyển Team sang Project khác với các Issue đã liên kết'
      USING ERRCODE = '23503', CONSTRAINT = 'Team_issue_project_check';
  END IF;
  RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER "Team_issue_project_check"
  AFTER UPDATE OF "projectId" ON "Team"
  FOR EACH ROW EXECUTE FUNCTION "enforce_team_issue_project"();

COMMIT;
