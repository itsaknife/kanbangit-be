import { randomUUID } from 'node:crypto';

import { readFileSync, existsSync } from 'node:fs';

import { parse } from 'dotenv';

import { Pool, Client } from 'pg';
import type { PoolClient } from 'pg';

import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { AssistantHistoryService } from '../services/assistant-history.service.js';
import { AssistantService } from '../services/assistant.service.js';

describe.skipIf(process.env.RUN_ASSISTANT_HISTORY_DB_TESTS !== '1')(
  'Assistant history PostgreSQL isolation',
  { timeout: 30000 },
  () => {
    const schema = 'assistant_history_test_' + randomUUID().replaceAll('-', '');
    let setup: Client;
    let pool: Pool;
    let service: AssistantHistoryService;
    let created = false;
    const oldOrphan = randomUUID();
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
        readFileSync(
          'prisma/migrations/202612080023_assistant_history_preferences/migration.sql',
          'utf8',
        ),
      );
      await setup.query(
        `INSERT INTO "User" VALUES ('a'),('b'),('c'),('d');INSERT INTO "Repository" VALUES ('p'),('q');`,
      );
      await setup.query(
        readFileSync(
          'prisma/migrations/202612090024_assistant_chat_lifecycle/migration.sql',
          'utf8',
        ),
      );
      await setup.query(
        `INSERT INTO "AssistantAction"(id,"userId","projectId",tool,payload,result,state,"expiresAt") VALUES($1,'a','p','create_issue','{"title":"legacy secret"}','{"title":"legacy result"}','SUCCEEDED',NOW()+interval '10 minutes')`,
        [oldOrphan],
      );
      await setup.query(
        readFileSync(
          'prisma/migrations/202612090025_assistant_action_privacy/migration.sql',
          'utf8',
        ),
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
    it('recovers the original pending preview from its request without extending TTL and blocks deleted history', async () => {
      const u = { id: 'a' } as never,
        requestId = randomUUID();
      const c = await service.begin(u, 'q', 'create task', requestId);
      await service.finish(u, 'q', c.id, requestId, 'Review changes');
      const id = randomUUID();
      await setup.query(
        `INSERT INTO "AssistantAction"(id,"userId","projectId",tool,payload,state,"expiresAt","conversationId","chatRequestId") VALUES($1,'a','q','create_issue','{"title":"Task","trackerId":"t","status":"todo","priority":"normal"}','PENDING',NOW()+interval '10 minutes',$2,$3)`,
        [id, c.id, requestId],
      );
      const db = {
        ...(adapter(pool) as object),
        tracker: { findFirst: async () => ({ name: 'Task' }) },
      };
      const assistant = new AssistantService(
        { requireMember: async () => ({ connected: { aiAssistantEnabled: true } }) } as never,
        {} as never,
        {} as never,
        {} as never,
        db as never,
      );
      const before = (
        await setup.query('SELECT "expiresAt" FROM "AssistantAction" WHERE id=$1', [id])
      ).rows[0].expiresAt;
      const result = await assistant.recover(u, 'q', requestId);
      expect(result.reply?.action?.id).toBe(id);
      expect(result.reply?.action?.preview).toContainEqual({ field: 'priority', value: 'normal' });
      expect(
        (await setup.query('SELECT "expiresAt" FROM "AssistantAction" WHERE id=$1', [id])).rows[0]
          .expiresAt,
      ).toEqual(before);
      expect(await assistant.recover({ id: 'b' } as never, 'q', requestId)).toEqual({
        state: 'NOT_FOUND',
      });
      expect(await assistant.recover(u, 'p', requestId)).toEqual({ state: 'NOT_FOUND' });
      await service.remove(u, 'q', c.id);
      expect(await assistant.recover(u, 'q', requestId)).toEqual({ state: 'UNAVAILABLE' });
    });
    it('migration sanitizes orphan receipts while preserving successful execution status', async () => {
      const row = (
        await setup.query(
          'SELECT state,payload,result,"contentClearedAt" FROM "AssistantAction" WHERE id=$1',
          [oldOrphan],
        )
      ).rows[0];
      expect(row.state).toBe('SUCCEEDED');
      expect(row.payload).toEqual({});
      expect(row.result).toBeNull();
      expect(row.contentClearedAt).toBeInstanceOf(Date);
    });
    it('serializes an in-flight mutation with conversation deletion and scrubs its committed result', async () => {
      const req = randomUUID();
      const u = { id: 'a' } as never;
      const c = await service.begin(u, 'q', 'concurrent private', req);
      await service.finish(u, 'q', c.id, req, 'reply');
      const id = randomUUID();
      await setup.query(
        `INSERT INTO "AssistantAction"(id,"userId","projectId",tool,payload,state,"expiresAt","conversationId") VALUES($1,'a','q','create_issue','{"title":"secret"}','RUNNING',NOW()+interval '10 minutes',$2)`,
        [id, c.id],
      );
      const writer = await pool.connect();
      let deletion: Promise<unknown> | undefined;
      try {
        await writer.query('BEGIN');
        await writer.query('SELECT id FROM "AssistantConversation" WHERE id=$1 FOR KEY SHARE', [
          c.id,
        ]);
        await writer.query(
          `UPDATE "AssistantAction" SET state='SUCCEEDED',result='{"title":"secret result"}' WHERE id=$1`,
          [id],
        );
        deletion = service.remove(u, 'q', c.id);
        await writer.query('COMMIT');
        await deletion;
      } finally {
        await writer.query('ROLLBACK');
        writer.release();
        await deletion?.catch(() => undefined);
      }
      const row = (
        await setup.query(
          'SELECT state,payload,result,"contentClearedAt" FROM "AssistantAction" WHERE id=$1',
          [id],
        )
      ).rows[0];
      expect(row.state).toBe('SUCCEEDED');
      expect(row.payload).toEqual({});
      expect(row.result).toBeNull();
      expect(row.contentClearedAt).toBeInstanceOf(Date);
    });
    it('clears all action content on deletion and prevents late writes from restoring it', async () => {
      const u = { id: 'a' } as never;
      const req = randomUUID();
      const c = await service.begin(u, 'p', 'private text', req);
      await service.finish(u, 'p', c.id, req, 'reply');
      const ids: string[] = [];
      for (const state of [
        'PENDING',
        'RUNNING',
        'SUCCEEDED',
        'CANCELED',
        'EXPIRED',
        'REVIEW_REQUIRED',
      ]) {
        const id = randomUUID();
        ids.push(id);
        await setup.query(
          `INSERT INTO "AssistantAction"(id,"userId","projectId",tool,payload,result,state,"expiresAt","conversationId") VALUES($1,'a','p','create_issue','{"title":"secret"}','{"title":"secret result"}',$2,NOW()+interval '10 minutes',$3)`,
          [id, state, c.id],
        );
      }
      await service.remove(u, 'p', c.id);
      for (const id of ids) {
        const row = (
          await setup.query(
            'SELECT payload,result,"contentClearedAt","conversationId" FROM "AssistantAction" WHERE id=$1',
            [id],
          )
        ).rows[0];
        expect(row.payload).toEqual({});
        expect(row.result).toBeNull();
        expect(row.contentClearedAt).toBeInstanceOf(Date);
        expect(row.conversationId).toBeNull();
      }
      await setup.query(
        `UPDATE "AssistantAction" SET state='SUCCEEDED',payload='{"title":"restored"}',result='{"title":"restored"}',"contentClearedAt"=NULL WHERE id=$1`,
        [ids[1]],
      );
      const late = (
        await setup.query(
          'SELECT state,payload,result,"contentClearedAt" FROM "AssistantAction" WHERE id=$1',
          [ids[1]],
        )
      ).rows[0];
      expect(late.state).toBe('SUCCEEDED');
      expect(late.payload).toEqual({});
      expect(late.result).toBeNull();
      expect(late.contentClearedAt).toBeInstanceOf(Date);
      expect(
        (
          await setup.query(
            'SELECT count(*)::int AS n FROM "AssistantMessage" WHERE "conversationId"=$1',
            [c.id],
          )
        ).rows[0].n,
      ).toBe(0);
    });
    it('bulk deletion clears successful receipts only in the selected user/project scope', async () => {
      const ids: string[] = [];
      for (const [userId, projectId] of [
        ['b', 'p'],
        ['b', 'q'],
        ['a', 'p'],
      ]) {
        const req = randomUUID();
        const u = { id: userId } as never;
        const c = await service.begin(u, projectId, 'private', req);
        await service.finish(u, projectId, c.id, req, 'reply');
        const id = randomUUID();
        ids.push(id);
        await setup.query(
          `INSERT INTO "AssistantAction"(id,"userId","projectId",tool,payload,result,state,"expiresAt","conversationId") VALUES($1,$2,$3,'create_issue','{"title":"secret"}','{"title":"result"}','SUCCEEDED',NOW()+interval '10 minutes',$4)`,
          [id, userId, projectId, c.id],
        );
      }
      await service.removeAll({ id: 'b' } as never, 'p', true);
      for (let i = 0; i < ids.length; i++) {
        const row = (
          await setup.query(
            'SELECT payload,result,"contentClearedAt" FROM "AssistantAction" WHERE id=$1',
            [ids[i]],
          )
        ).rows[0];
        expect(row.payload).toEqual(i === 0 ? {} : { title: 'secret' });
        expect(row.result).toEqual(i === 0 ? null : { title: 'result' });
      }
    });
    it('automatic expiry deletes history and sanitizes successful receipts', async () => {
      const req = randomUUID();
      const u = { id: 'b' } as never;
      const c = await service.begin(u, 'q', 'expired private', req);
      await service.finish(u, 'q', c.id, req, 'reply');
      const id = randomUUID();
      await setup.query(
        `INSERT INTO "AssistantAction"(id,"userId","projectId",tool,payload,result,state,"expiresAt","conversationId") VALUES($1,'b','q','create_issue','{"title":"secret"}','{"title":"secret"}','SUCCEEDED',NOW()+interval '10 minutes',$2)`,
        [id, c.id],
      );
      await setup.query(
        `UPDATE "AssistantConversation" SET "expiresAt"=NOW()-interval '1 second' WHERE id=$1`,
        [c.id],
      );
      service.onModuleInit();
      for (let i = 0; i < 100; i++) {
        if (
          !(await setup.query('SELECT id FROM "AssistantConversation" WHERE id=$1', [c.id]))
            .rowCount
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      service.onModuleDestroy();
      const row = (
        await setup.query(
          'SELECT payload,result,"contentClearedAt" FROM "AssistantAction" WHERE id=$1',
          [id],
        )
      ).rows[0];
      expect(row.payload).toEqual({});
      expect(row.result).toBeNull();
      expect(row.contentClearedAt).toBeInstanceOf(Date);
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
      await (service as unknown as { cleanup(): Promise<void> }).cleanup();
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
      expect(older).toHaveLength(5);
      expect(older.some((m) => first.slice(0, 30).some((n) => n.id === m.id))).toBe(false);
    });
    it('stores retention per user and project, including the 30-day default', async () => {
      expect(await service.settings({ id: 'c' } as never, 'p')).toEqual({ retentionDays: 30 });
      await service.updateSettings({ id: 'c' } as never, 'p', 7);
      expect(await service.settings({ id: 'c' } as never, 'p')).toEqual({ retentionDays: 7 });
      expect(await service.settings({ id: 'c' } as never, 'q')).toEqual({ retentionDays: 30 });
      expect(await service.settings({ id: 'd' } as never, 'p')).toEqual({ retentionDays: 30 });
      await expect(service.updateSettings({ id: 'c' } as never, 'p', 8)).rejects.toThrow();
      await expect(
        setup.query(`UPDATE "AssistantHistoryPreference" SET "retentionDays"=8 WHERE "userId"='c'`),
      ).rejects.toThrow();
    });
    it('uses the chosen inactivity window and renews it on a new turn', async () => {
      await service.updateSettings({ id: 'c' } as never, 'p', 7);
      const request = randomUUID();
      const r = await service.begin({ id: 'c' } as never, 'p', 'retention', request);
      await service.finish({ id: 'c' } as never, 'p', r.id, request, 'answer');
      const before = (
        await setup.query(
          `SELECT EXTRACT(EPOCH FROM ("expiresAt"-"updatedAt"))/86400 AS days FROM "AssistantConversation" WHERE id=$1`,
          [r.id],
        )
      ).rows[0];
      expect(Number(before.days)).toBe(7);
      await setup.query(
        `UPDATE "AssistantConversation" SET "updatedAt"=NOW()-interval '6 days',"expiresAt"=NOW()+interval '1 day' WHERE id=$1`,
        [r.id],
      );
      const next = randomUUID();
      await service.begin({ id: 'c' } as never, 'p', 'continue', next, r.id);
      await service.finish({ id: 'c' } as never, 'p', r.id, next, 'renewed');
      const age = (
        await setup.query(
          `SELECT EXTRACT(EPOCH FROM ("expiresAt"-NOW()))/86400 AS days FROM "AssistantConversation" WHERE id=$1`,
          [r.id],
        )
      ).rows[0];
      expect(Number(age.days)).toBeGreaterThan(6.9);
    });
    it('shortening retention hides old conversations and expires pending actions without affecting others', async () => {
      const r = await service.begin({ id: 'd' } as never, 'p', 'old', randomUUID());
      await setup.query(
        `UPDATE "AssistantConversation" SET "updatedAt"=NOW()-interval '15 days' WHERE id=$1`,
        [r.id],
      );
      const action = randomUUID();
      await setup.query(
        `INSERT INTO "AssistantAction"(id,"userId","projectId",tool,payload,state,"expiresAt","conversationId") VALUES($1,'d','p','create_issue','{"title":"secret"}','PENDING',NOW()+interval '10 minutes',$2)`,
        [action, r.id],
      );
      await service.updateSettings({ id: 'd' } as never, 'p', 14);
      await expect(service.messages({ id: 'd' } as never, 'p', r.id)).rejects.toThrow();
      expect(
        (await setup.query(`SELECT state,payload FROM "AssistantAction" WHERE id=$1`, [action]))
          .rows[0],
      ).toEqual({ state: 'EXPIRED', payload: {} });
      // Increasing retention must not resurrect a conversation that already expired.
      await service.updateSettings({ id: 'd' } as never, 'p', 30);
      await expect(service.messages({ id: 'd' } as never, 'p', r.id)).rejects.toThrow();
      expect(await service.settings({ id: 'c' } as never, 'p')).toEqual({ retentionDays: 7 });
    });
    it('bulk deletion removes only the current user project and cancels pending confirmations', async () => {
      const c = { id: 'c' } as never;
      await service.updateSettings(c, 'p', 7);
      const own = await service.begin(c, 'p', 'delete me', randomUUID());
      const otherProject = await service.begin(c, 'q', 'keep project', randomUUID());
      const otherUser = await service.begin({ id: 'd' } as never, 'p', 'keep user', randomUUID());
      const action = randomUUID();
      await setup.query(
        `INSERT INTO "AssistantAction"(id,"userId","projectId",tool,payload,state,"expiresAt","conversationId") VALUES($1,'c','p','create_issue','{}','PENDING',NOW()+interval '10 minutes',$2)`,
        [action, own.id],
      );
      await expect(service.removeAll(c, 'p', false)).rejects.toThrow();
      const result = await service.removeAll(c, 'p', true);
      expect(result.deleted).toBeGreaterThan(0);
      expect(await service.list(c, 'p')).toEqual([]);
      expect(await service.messages(c, 'q', otherProject.id)).toHaveLength(0);
      expect(await service.messages({ id: 'd' } as never, 'p', otherUser.id)).toHaveLength(0);
      expect(
        (
          await setup.query(`SELECT state,"conversationId" FROM "AssistantAction" WHERE id=$1`, [
            action,
          ])
        ).rows[0],
      ).toEqual({ state: 'EXPIRED', conversationId: null });
      await expect(service.finish(c, 'p', own.id, randomUUID(), 'late')).rejects.toThrow();
      expect(await service.settings(c, 'p')).toEqual({ retentionDays: 7 });
    });
    it('failed turns are removed while earlier successful messages survive', async () => {
      const u = { id: 'a' } as never;
      const first = randomUUID(),
        next = randomUUID();
      const c = await service.begin(u, 'p', 'successful', first);
      await service.finish(u, 'p', c.id, first, 'answer');
      await service.begin(u, 'p', 'provider failed', next, c.id);
      await service.finish(u, 'p', c.id, next);
      expect((await service.messages(u, 'p', c.id)).map((m) => m.text)).toEqual([
        'answer',
        'successful',
      ]);
      expect(
        (await setup.query('SELECT id FROM "AssistantMessage" WHERE "requestId"=$1', [next]))
          .rowCount,
      ).toBe(0);
      expect(
        (await setup.query('SELECT state FROM "AssistantChatRequest" WHERE id=$1', [next])).rows[0]
          .state,
      ).toBe('FAILED');
    });
    it('cancel before admission leaves no chat and cannot affect another user or project', async () => {
      const u = { id: 'a' } as never,
        r = randomUUID();
      await service.discard(u, 'p', r, 'CANCELED');
      await expect(service.begin(u, 'p', 'too late', r)).rejects.toThrow('canceled');
      await expect(service.discard({ id: 'd' } as never, 'p', r, 'CANCELED')).rejects.toThrow();
      await expect(service.discard(u, 'q', r, 'CANCELED')).rejects.toThrow();
      expect(
        (await setup.query('SELECT id FROM "AssistantMessage" WHERE "requestId"=$1', [r])).rowCount,
      ).toBe(0);
    });
    it('cancel during processing rejects late completion and removes an empty conversation', async () => {
      const u = { id: 'a' } as never,
        r = randomUUID();
      const c = await service.begin(u, 'q', 'stop me', r);
      await service.discard(u, 'q', r, 'CANCELED');
      await expect(service.finish(u, 'q', c.id, r, 'late reply')).rejects.toThrow();
      await expect(service.assertRequest(u, 'q', r)).rejects.toThrow();
      expect(
        (await setup.query('SELECT id FROM "AssistantConversation" WHERE id=$1', [c.id])).rowCount,
      ).toBe(0);
    });
    it('cancel racing with completion removes the turn and invalidates its pending preview', async () => {
      const u = { id: 'a' } as never,
        r = randomUUID();
      const c = await service.begin(u, 'q', 'race', r),
        action = randomUUID();
      await setup.query(
        `INSERT INTO "AssistantAction"(id,"userId","projectId",tool,payload,state,"expiresAt","conversationId","chatRequestId") VALUES($1,'a','q','create_issue','{}','PENDING',NOW()+interval '10 minutes',$2,$3)`,
        [action, c.id, r],
      );
      await Promise.allSettled([
        service.finish(u, 'q', c.id, r, 'complete'),
        service.discard(u, 'q', r, 'CANCELED'),
      ]);
      expect(
        (await setup.query('SELECT id FROM "AssistantMessage" WHERE "requestId"=$1', [r])).rowCount,
      ).toBe(0);
      expect(
        (await setup.query('SELECT state FROM "AssistantAction" WHERE id=$1', [action])).rows[0]
          .state,
      ).toBe('EXPIRED');
      expect(
        (await setup.query('SELECT state FROM "AssistantChatRequest" WHERE id=$1', [r])).rows[0]
          .state,
      ).toBe('CANCELED');
    });
    it('abandoned drafts expire after their processing lease without entering history', async () => {
      const u = { id: 'a' } as never,
        r = randomUUID(),
        c = await service.begin(u, 'q', 'abandoned', r);
      expect(
        ((await service.list(u, 'q')) as { id: string }[]).some((row) => row.id === c.id),
      ).toBe(false);
      await setup.query(
        `UPDATE "AssistantChatRequest" SET "expiresAt"=NOW()-interval '1 minute' WHERE id=$1`,
        [r],
      );
      await setup.query(
        `UPDATE "AssistantConversation" SET "busyUntil"=NOW()-interval '1 minute' WHERE id=$1`,
        [c.id],
      );
      await (service as unknown as { cleanup(): Promise<void> }).cleanup();
      expect(
        (await setup.query('SELECT id FROM "AssistantMessage" WHERE "requestId"=$1', [r])).rowCount,
      ).toBe(0);
      expect(
        (await setup.query('SELECT id FROM "AssistantConversation" WHERE id=$1', [c.id])).rowCount,
      ).toBe(0);
    });
  },
);
