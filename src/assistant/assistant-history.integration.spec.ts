import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { parse } from 'dotenv';
import { Pool, Client, type PoolClient } from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { AssistantHistoryService } from './assistant-history.service.js';
describe.skipIf(process.env.RUN_ASSISTANT_HISTORY_DB_TESTS !== '1')(
  'Assistant history PostgreSQL isolation',
  () => {
    const schema = 'assistant_history_test_' + randomUUID().replaceAll('-', '');
    let setup: Client;
    let pool: Pool;
    let service: AssistantHistoryService;
    let created = false;
    function adapter(client: Pool | PoolClient): unknown {
      const query = async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.reduce((s, p, i) => s + (i ? '$' + i : '') + p, '');
        return client.query(sql, values);
      };
      return {
        $queryRaw: async (parts: TemplateStringsArray, ...v: unknown[]) =>
          (await query(parts, ...v)).rows,
        $executeRaw: async (parts: TemplateStringsArray, ...v: unknown[]) =>
          (await query(parts, ...v)).rowCount,
        $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
          const c = await pool.connect();
          try {
            await c.query('BEGIN');
            const r = await fn(adapter(c));
            await c.query('COMMIT');
            return r;
          } catch (e) {
            await c.query('ROLLBACK');
            throw e;
          } finally {
            c.release();
          }
        },
      };
    }
    beforeAll(async () => {
      const env = { ...(existsSync('.env') ? parse(readFileSync('.env')) : {}), ...process.env };
      if (!env.DATABASE_URL) throw new Error('DATABASE_URL required');
      const config = {
        connectionString: env.DATABASE_URL,
        ssl: env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
        connectionTimeoutMillis: 10000,
      };
      setup = new Client(config);
      await setup.connect();
      await setup.query('CREATE SCHEMA "' + schema + '"');
      created = true;
      await setup.query('SET search_path TO "' + schema + '"');
      await setup.query(
        'CREATE TABLE "User"(id TEXT PRIMARY KEY);CREATE TABLE "Repository"(id TEXT PRIMARY KEY);',
      );
      await setup.query(
        readFileSync('prisma/migrations/202612080021_ai_assistant/migration.sql', 'utf8'),
      );
      await setup.query(
        readFileSync('prisma/migrations/202612080022_assistant_history/migration.sql', 'utf8'),
      );
      await setup.query(
        `INSERT INTO "User" VALUES ('a'),('b');INSERT INTO "Repository" VALUES ('p'),('q');`,
      );
      pool = new Pool({ ...config, options: '-c search_path=' + schema, max: 4 });
      service = new AssistantHistoryService(
        adapter(pool) as never,
        { requireMember: async () => ({}) } as never,
      );
    }, 30000);
    afterAll(async () => {
      await pool?.end();
      if (setup) {
        if (created && /^assistant_history_test_[a-f0-9]{32}$/.test(schema))
          await setup.query('DROP SCHEMA "' + schema + '" CASCADE');
        await setup.end();
      }
    });
    it('persists messages and never exposes another users conversation', async () => {
      const r = await service.begin({ id: 'a' } as never, 'p', 'hello', randomUUID());
      await service.finish(
        { id: 'a' } as never,
        'p',
        r.id,
        (
          await setup.query(
            'SELECT "requestId" FROM "AssistantMessage" WHERE "conversationId"=$1',
            [r.id],
          )
        ).rows[0].requestId,
        'answer',
      );
      const rows = await service.messages({ id: 'a' } as never, 'p', r.id);
      expect(rows.map((m) => m.text)).toEqual(['answer', 'hello']);
      await expect(service.messages({ id: 'b' } as never, 'p', r.id)).rejects.toThrow();
      await expect(service.messages({ id: 'a' } as never, 'q', r.id)).rejects.toThrow();
    });
    it('replays the same request without duplicate rows', async () => {
      const req = randomUUID();
      const r = await service.begin({ id: 'a' } as never, 'p', 'repeat', req);
      await service.finish({ id: 'a' } as never, 'p', r.id, req, 'done');
      const replay = await service.begin({ id: 'a' } as never, 'p', 'repeat', req);
      expect(replay.replay?.text).toBe('done');
      expect(await service.messages({ id: 'a' } as never, 'p', r.id)).toHaveLength(2);
    });
    it('rejects overlapping turns and cleans pending actions when deleting', async () => {
      const req = randomUUID(),
        r = await service.begin({ id: 'a' } as never, 'p', 'first', req);
      await expect(
        service.begin({ id: 'a' } as never, 'p', 'second', randomUUID(), r.id),
      ).rejects.toThrow('processing');
      await setup.query(
        `INSERT INTO "AssistantAction"(id,"userId","projectId",tool,payload,state,"expiresAt","conversationId") VALUES($1,'a','p','create_issue','{}','PENDING',NOW()+interval '10 minutes',$2)`,
        [randomUUID(), r.id],
      );
      await service.remove({ id: 'a' } as never, 'p', r.id);
      expect(
        (
          await setup.query(
            `SELECT state,"conversationId" FROM "AssistantAction" WHERE state='EXPIRED'`,
          )
        ).rows[0],
      ).toEqual({ state: 'EXPIRED', conversationId: null });
      expect(
        (await setup.query('SELECT id FROM "AssistantMessage" WHERE "conversationId"=$1', [r.id]))
          .rowCount,
      ).toBe(0);
    });
    it('hides expired history and cascades deletion', async () => {
      const r = await service.begin({ id: 'b' } as never, 'p', 'expire', randomUUID());
      await setup.query(
        `UPDATE "AssistantConversation" SET "expiresAt"=NOW()-interval '1 second' WHERE id=$1`,
        [r.id],
      );
      await expect(service.messages({ id: 'b' } as never, 'p', r.id)).rejects.toThrow();
      const newer = await service.begin({ id: 'b' } as never, 'q', 'new', randomUUID());
      expect(
        (await setup.query('SELECT id FROM "AssistantConversation" WHERE id=$1', [r.id])).rowCount,
      ).toBe(0);
      await setup.query(`DELETE FROM "User" WHERE id='b'`);
      expect(
        (
          await setup.query('SELECT id FROM "AssistantMessage" WHERE "conversationId"=$1', [
            newer.id,
          ])
        ).rowCount,
      ).toBe(0);
    });
    it('does not duplicate simultaneous submissions with the same request id', async () => {
      const requestId = randomUUID();
      const results = await Promise.allSettled([
        service.begin({ id: 'a' } as never, 'p', 'same', requestId),
        service.begin({ id: 'a' } as never, 'p', 'same', requestId),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(
        (await setup.query('SELECT id FROM "AssistantMessage" WHERE "requestId"=$1', [requestId]))
          .rowCount,
      ).toBe(1);
    });
    it('pages older messages without duplicating the boundary', async () => {
      const r = await service.begin({ id: 'a' } as never, 'p', 'page', randomUUID());
      const prefix = randomUUID();
      await setup.query(
        `INSERT INTO "AssistantMessage"(id,"conversationId","requestId",role,text,state) SELECT $1||n,$2,$1||n,'assistant',n::text,'COMPLETE' FROM generate_series(1,35)n`,
        [prefix, r.id],
      );
      const first = await service.messages({ id: 'a' } as never, 'p', r.id);
      expect(first).toHaveLength(31);
      const older = await service.messages(
        { id: 'a' } as never,
        'p',
        r.id,
        Number(first[29].sequence),
      );
      expect(older).toHaveLength(6);
      expect(older.some((m) => first.slice(0, 30).some((n) => n.id === m.id))).toBe(false);
    });
  },
);
