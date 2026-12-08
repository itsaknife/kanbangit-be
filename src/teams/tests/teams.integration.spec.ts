import { randomUUID } from 'node:crypto';

import { existsSync, readFileSync } from 'node:fs';

import { parse } from 'dotenv';

import { Client } from 'pg';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Opt-in, disposable schema: exercises only the Team migration and its constraints.
describe.skipIf(process.env.RUN_TEAM_DB_TESTS !== '1')('M7 Team PostgreSQL constraints', () => {
  const schema = `teams_test_${randomUUID().replaceAll('-', '')}`;
  let client: Client;
  let created = false;

  beforeAll(async () => {
    const config = { ...(existsSync('.env') ? parse(readFileSync('.env')) : {}), ...process.env };
    if (!config.DATABASE_URL) throw new Error('DATABASE_URL required for RUN_TEAM_DB_TESTS=1');
    client = new Client({
      connectionString: config.DATABASE_URL,
      ssl: config.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
      connectionTimeoutMillis: 10000,
      statement_timeout: 10000,
    });
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    await client.query(`SET search_path TO "${schema}"`);
    // Minimum existing tables needed by this additive migration, in isolation.
    await client.query(`
      CREATE TABLE "Repository" (id TEXT PRIMARY KEY);
      CREATE TABLE "RepositoryMember" (
        id TEXT PRIMARY KEY, "projectId" TEXT NOT NULL REFERENCES "Repository"(id),
        UNIQUE(id, "projectId")
      );
      CREATE TABLE "Issue" (
        id TEXT PRIMARY KEY, "projectId" TEXT NOT NULL REFERENCES "Repository"(id)
      );
    `);
    await client.query(readFileSync('prisma/migrations/202611180010_teams/migration.sql', 'utf8'));
  }, 30000);

  afterAll(async () => {
    if (!client) return;
    try {
      if (created && /^teams_test_[a-f0-9]{32}$/.test(schema)) {
        await client.query('ROLLBACK');
        await client.query(`DROP SCHEMA "${schema}" CASCADE`);
      }
    } finally {
      await client.end();
    }
  });

  beforeEach(async () => {
    await client.query(
      'TRUNCATE "Repository", "RepositoryMember", "Issue", "Team", "TeamMember" CASCADE',
    );
    await client.query(`
      INSERT INTO "Repository" VALUES ('p1'), ('p2');
      INSERT INTO "RepositoryMember" VALUES ('m1','p1'), ('m2','p2');
      INSERT INTO "Team" (id, "projectId", name, "updatedAt") VALUES
        ('t1','p1','Backend',CURRENT_TIMESTAMP), ('t2','p2','Backend',CURRENT_TIMESTAMP);
      INSERT INTO "Issue" (id, "projectId", "teamId") VALUES ('i1','p1','t1'), ('i2','p2','t2');
    `);
  });

  it('rejects cross-project issue Team inserts and edits', async () => {
    await expect(
      client.query(`INSERT INTO "Issue" (id,"projectId","teamId") VALUES ('bad','p1','t2')`),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      client.query(`UPDATE "Issue" SET "teamId"='t2' WHERE id='i1'`),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      client.query(`UPDATE "Issue" SET "projectId"='p2' WHERE id='i1'`),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('rejects moving a Team away from its assigned issues', async () => {
    await expect(
      client.query(`UPDATE "Team" SET "projectId"='p2',name='Moved' WHERE id='t1'`),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('enforces same-project Team membership at both foreign keys', async () => {
    await expect(
      client.query(
        `INSERT INTO "TeamMember" (id,"projectId","teamId","repositoryMemberId") VALUES ('bad','p1','t1','m2')`,
      ),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      client.query(
        `INSERT INTO "TeamMember" (id,"projectId","teamId","repositoryMemberId") VALUES ('bad','p2','t1','m2')`,
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('permits many Teams per member but rejects duplicate membership', async () => {
    await client.query(
      `INSERT INTO "Team" (id,"projectId",name,"updatedAt") VALUES ('t3','p1','Frontend',CURRENT_TIMESTAMP)`,
    );
    await client.query(
      `INSERT INTO "TeamMember" (id,"projectId","teamId","repositoryMemberId") VALUES ('tm1','p1','t1','m1'),('tm3','p1','t3','m1')`,
    );
    await expect(
      client.query(
        `INSERT INTO "TeamMember" (id,"projectId","teamId","repositoryMemberId") VALUES ('dup','p1','t1','m1')`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('rejects duplicate names within a Project', async () => {
    await expect(
      client.query(
        `INSERT INTO "Team" (id,"projectId",name,"updatedAt") VALUES ('dup','p1','Backend',CURRENT_TIMESTAMP)`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('unassigns issues and removes memberships on raw Team deletion while preserving their project', async () => {
    await client.query(
      `INSERT INTO "TeamMember" (id,"projectId","teamId","repositoryMemberId") VALUES ('tm1','p1','t1','m1')`,
    );
    await client.query(`DELETE FROM "Team" WHERE id='t1'`);
    expect(
      (await client.query(`SELECT "projectId", "teamId" FROM "Issue" WHERE id='i1'`)).rows,
    ).toEqual([{ projectId: 'p1', teamId: null }]);
    expect((await client.query(`SELECT id FROM "TeamMember" WHERE "teamId"='t1'`)).rows).toEqual(
      [],
    );
    expect((await client.query(`SELECT "teamId" FROM "Issue" WHERE id='i2'`)).rows).toEqual([
      { teamId: 't2' },
    ]);
  });

  it('rolls back issue unassignment when Team deletion cannot commit', async () => {
    await client.query('BEGIN');
    await client.query(`UPDATE "Issue" SET "teamId"=NULL WHERE "projectId"='p1' AND "teamId"='t1'`);
    await client.query(`DELETE FROM "Team" WHERE id='t1'`);
    await client.query('ROLLBACK');
    expect((await client.query(`SELECT "teamId" FROM "Issue" WHERE id='i1'`)).rows).toEqual([
      { teamId: 't1' },
    ]);
    expect((await client.query(`SELECT id FROM "Team" WHERE id='t1'`)).rows).toHaveLength(1);
  });
});
