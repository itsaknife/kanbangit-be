import 'reflect-metadata';

import { randomUUID } from 'node:crypto';

import { existsSync, readFileSync, readdirSync } from 'node:fs';

import { Client } from 'pg';

import { parse } from 'dotenv';

import { PrismaPg } from '@prisma/adapter-pg';

import { ConfigService } from '@nestjs/config';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PrismaClient } from '../generated/prisma/client.js';
import type { User } from '../generated/prisma/client.js';

import type { PrismaService } from '../prisma/services/prisma.service.js';

import type { Env } from '../config/types/env.types.js';

import type { GithubService } from '../github/services/github.service.js';

import type { RealtimeGateway } from '../realtime/gateways/realtime.gateway.js';

import type { EmbeddingService } from '../ai/services/embedding.service.js';

import type { MailService } from '../mail/services/mail.service.js';

import { AccessService } from '../access/services/access.service.js';

import { CollaborationAccess } from '../collaboration/services/collaboration-access.service.js';

import { CommentsService } from '../comments/services/comments.service.js';

import { WorklogsService } from '../worklogs/services/worklogs.service.js';

import { NotificationPreferencesController } from '../notifications/controllers/notification-preferences.controller.js';

import { NotificationsController } from '../notifications/controllers/notifications.controller.js';

import { NotificationWorker } from '../notifications/workers/notification.worker.js';

import { ProjectMembersService } from '../project-members/services/project-members.service.js';

import { IssuesService } from '../issues/services/issues.service.js';

import { IssueDeletionService } from '../issues/services/issue-deletion.service.js';

import { NotificationsService } from '../notifications/services/notifications.service.js';

import { NotificationRetentionWorker } from '../notifications/workers/notification-retention.worker.js';

import { enqueueNotification } from '../notifications/utils/notification.delivery.js';

import { notificationEventHash } from '../notifications/utils/notification-retention.rules.js';

// Opt in explicitly. Every application query uses a disposable schema, including
// raw SQL in services/triggers. No server or background timer is started.
describe.skipIf(process.env.RUN_M7_DB_TESTS !== '1')(
  'M7 isolated PostgreSQL integration',
  { timeout: 60000 },
  () => {
    const schema = `m7_test_${randomUUID().replaceAll('-', '')}`;
    let sql: Client | undefined;
    let connected = false;
    let schemaCreated = false;
    let db: PrismaClient;
    let preferences: NotificationPreferencesController;
    let members: ProjectMembersService;
    let issues: IssuesService;
    let deletion: IssueDeletionService;
    let notifications: NotificationsService;
    const mail = {
      configured: true,
      send: vi.fn(async (_to: string, _subject: string, _text: string, _key?: string) => {}),
    };
    const realtime = {
      emitIssueCreated: vi.fn(),
      emitIssueUpdated: vi.fn(),
      emitIssueDeleted: vi.fn(),
      refreshRepoAccess: vi.fn(async () => {}),
    };
    const github = new Proxy(
      {},
      {
        get: () =>
          vi.fn(() => {
            throw new Error('Unexpected external GitHub request');
          }),
      },
    ) as GithubService;
    const legacy = {
      user: randomUUID(),
      project: randomUUID(),
      member: randomUUID(),
      tracker: randomUUID(),
      issue: randomUUID(),
      worklog: randomUUID(),
      comment: randomUUID(),
      history: randomUUID(),
    };
    let beforeCounts: Record<string, number>;
    let afterCounts: Record<string, number>;

    async function counts() {
      const result: Record<string, number> = {};
      for (const table of [
        'User',
        'Repository',
        'RepositoryMember',
        'Tracker',
        'Issue',
        'Worklog',
        'Comment',
        'IssueStatusHistory',
      ]) {
        result[table] = Number(
          (await sql!.query(`SELECT count(*) FROM "${schema}"."${table}"`)).rows[0].count,
        );
      }
      return result;
    }

    async function seedBeforeM7() {
      await sql!.query(
        `INSERT INTO "User" (id,login,"avatarUrl","updatedAt") VALUES ($1,'pre-m7-owner','',now())`,
        [legacy.user],
      );
      await sql!.query(
        `INSERT INTO "Repository" (id,name,"fullName","providerType","connectedById") VALUES ($1,'Pre M7','Pre M7','KANBANGIT',$2)`,
        [legacy.project, legacy.user],
      );
      await sql!.query(
        `INSERT INTO "RepositoryMember" (id,"projectId","userId",login,role,"updatedAt") VALUES ($1,$2,$3,'pre-m7-owner','OWNER',now())`,
        [legacy.member, legacy.project, legacy.user],
      );
      await sql!.query(
        `INSERT INTO "Tracker" (id,"projectId",name,prefix,color,"updatedAt") VALUES ($1,$2,'Task','TASK','#123456',now())`,
        [legacy.tracker, legacy.project],
      );
      await sql!.query(
        `INSERT INTO "Issue" (id,"projectId","trackerId","issueCode",title,state,status,"updatedAt") VALUES ($1,$2,$3,'TASK-001','Pre M7 history','open','todo',now())`,
        [legacy.issue, legacy.project, legacy.tracker],
      );
      await sql!.query(
        `INSERT INTO "Worklog" (id,"issueId","memberId","startAt","endAt","durationMinutes","updatedAt") VALUES ($1,$2,$3,'2026-01-01T01:00:00Z','2026-01-01T02:00:00Z',60,now())`,
        [legacy.worklog, legacy.issue, legacy.member],
      );
      await sql!.query(
        `INSERT INTO "Comment" (id,"issueId","authorId",content,"updatedAt") VALUES ($1,$2,$3,'Historical comment',now())`,
        [legacy.comment, legacy.issue, legacy.member],
      );
      await sql!.query(
        `INSERT INTO "IssueStatusHistory" (id,"issueId","toStatus","changedById") VALUES ($1,$2,'todo',$3)`,
        [legacy.history, legacy.issue, legacy.member],
      );
      beforeCounts = await counts();
    }

    beforeAll(async () => {
      const env = { ...(existsSync('.env') ? parse(readFileSync('.env')) : {}), ...process.env };
      if (!env.DATABASE_URL) throw new Error('RUN_M7_DB_TESTS requires DATABASE_URL');
      const ssl = env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false;
      sql = new Client({ connectionString: env.DATABASE_URL, ssl, connectionTimeoutMillis: 10000 });
      await sql.connect();
      connected = true;
      const vector = (
        await sql.query(
          `SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector'`,
        )
      ).rows[0]?.nspname as string | undefined;
      if (!vector || !/^[a-z_][a-z0-9_]*$/.test(vector))
        throw new Error(
          'A preinstalled vector extension is required; this test never installs shared extensions',
        );
      await sql.query(`CREATE SCHEMA "${schema}"`);
      schemaCreated = true;
      await sql.query(`SET search_path TO "${schema}","${vector}"`);
      const migrations = readdirSync('prisma/migrations')
        .filter((name) => /^\d+_/.test(name))
        .sort();
      for (const prefix of ['202611180010', '202611180011', '202611180012', '202611180013']) {
        if (!migrations.some((name) => name.startsWith(prefix)))
          throw new Error(`Missing M7 migration ${prefix}`);
      }
      for (const migration of migrations) {
        if (migration.startsWith('202611180010')) await seedBeforeM7();
        // M6 replay pattern, excluding the baseline's shared infrastructure DDL.
        // Fail closed if another migration ever explicitly targets public.
        const source = readFileSync(`prisma/migrations/${migration}/migration.sql`, 'utf8')
          .replace(/^CREATE EXTENSION IF NOT EXISTS vector;\s*$/m, '')
          .replace(/^CREATE SCHEMA IF NOT EXISTS "public";\s*$/m, '');
        if (
          /\bpublic\s*\.|"public"\s*\.|CREATE\s+(?:SCHEMA|EXTENSION)|SET\s+search_path/i.test(
            source,
          )
        )
          throw new Error(`Migration ${migration} escapes schema isolation`);
        await sql.query(source);
      }
      afterCounts = await counts();
      db = new PrismaClient({
        adapter: new PrismaPg(
          {
            connectionString: env.DATABASE_URL,
            ssl,
            options: `-c search_path=${schema},${vector}`,
            max: 4,
          },
          { schema },
        ),
      });
      expect(
        (await db.$queryRaw<{ current_schema: string }[]>`SELECT current_schema()`)[0]
          .current_schema,
      ).toBe(schema);
      const prisma = db as PrismaService;
      const access = new AccessService(github, prisma);
      preferences = new NotificationPreferencesController(new CollaborationAccess(prisma));
      members = new ProjectMembersService(
        prisma,
        mail as unknown as MailService,
        new ConfigService({ FRONTEND_URL: 'https://app.example.test' }) as ConfigService<Env, true>,
        realtime as unknown as RealtimeGateway,
      );
      notifications = new NotificationsService(prisma);
      issues = new IssuesService(
        prisma,
        github,
        access,
        realtime as unknown as RealtimeGateway,
        { queueRepo: vi.fn() } as unknown as EmbeddingService,
        notifications,
      );
      deletion = new IssueDeletionService(
        new CollaborationAccess(prisma),
        realtime as unknown as RealtimeGateway,
      );
    }, 120000);

    afterAll(async () => {
      try {
        await db?.$disconnect();
      } finally {
        if (sql && connected) {
          try {
            // A failed migration can leave an explicit transaction aborted.
            await sql.query('ROLLBACK');
            if (schemaCreated && /^m7_test_[0-9a-f]{32}$/.test(schema))
              await sql.query(`DROP SCHEMA "${schema}" CASCADE`);
          } finally {
            await sql.end();
          }
        }
      }
    }, 60000);

    async function user(email = `${randomUUID()}@example.test`, verified = true): Promise<User> {
      return db.user.create({
        data: {
          login: `m7-${randomUUID()}`,
          avatarUrl: '',
          identities: {
            create: {
              provider: 'GOOGLE',
              providerUserId: randomUUID(),
              email,
              emailVerified: verified,
            },
          },
        },
      });
    }
    async function fixture(providerType: 'KANBANGIT' | 'GITHUB' = 'KANBANGIT') {
      const owner = await user();
      const member = await user();
      const project = await db.repository.create({
        data: {
          name: 'M7',
          fullName: randomUUID(),
          providerType,
          connectedById: owner.id,
          ...(providerType === 'GITHUB'
            ? { githubId: BigInt(Date.now()), owner: owner.login, isPrivate: false }
            : {}),
          members: {
            create: [
              { userId: owner.id, login: owner.login, role: 'OWNER' },
              { userId: member.id, login: member.login },
            ],
          },
          trackers: { create: { name: 'Task', prefix: 'TASK', color: '#123456' } },
        },
      });
      const tracker = await db.tracker.findFirstOrThrow({ where: { repositoryId: project.id } });
      const membership = await db.repositoryMember.findUniqueOrThrow({
        where: { repositoryId_userId: { repositoryId: project.id, userId: member.id } },
      });
      return { owner, member, project, tracker, membership };
    }
    it('replays all migrations with pre-010 rows, counts and historical attribution intact', async () => {
      expect(afterCounts).toEqual(beforeCounts);
      expect(Object.values(beforeCounts).every((count) => count > 0)).toBe(true);
      expect(await db.issue.findUniqueOrThrow({ where: { id: legacy.issue } })).toMatchObject({
        issueCode: 'TASK-001',
        deletedAt: null,
        teamId: null,
      });
      expect(await db.worklog.findUniqueOrThrow({ where: { id: legacy.worklog } })).toMatchObject({
        issueId: legacy.issue,
        memberId: legacy.member,
        personKey: legacy.user,
        durationMinutes: 60,
      });
      expect(await db.comment.findUniqueOrThrow({ where: { id: legacy.comment } })).toMatchObject({
        authorId: legacy.member,
        content: 'Historical comment',
      });
      expect(
        await db.issueStatusHistory.findUniqueOrThrow({ where: { id: legacy.history } }),
      ).toMatchObject({ changedById: legacy.member });
    });

    it('persists preferences independently per project and user, with email disabled by default', async () => {
      const f = await fixture(),
        other = await fixture();
      expect(await preferences.get(f.member, f.project.id)).toMatchObject({
        assignment: true,
        mention: true,
        status: true,
        deadline: true,
        emailAssignment: false,
        emailMention: false,
        emailStatus: false,
        emailDeadline: false,
      });
      await preferences.update(f.member, f.project.id, { assignment: false, emailStatus: false });
      expect(await preferences.get(f.member, f.project.id)).toMatchObject({
        assignment: false,
        emailStatus: false,
        emailAssignment: false,
        mention: true,
      });
      expect(await preferences.get(f.owner, f.project.id)).toMatchObject({
        assignment: true,
        emailStatus: false,
      });
      await expect(
        preferences.update(f.member, other.project.id, { emailDeadline: false }),
      ).rejects.toMatchObject({ status: 403 });
      expect(await db.notificationPreference.count({ where: { userId: f.member.id } })).toBe(1);
    });

    it('creates durable assignment/status events through issue writes, suppresses the actor and honors channels', async () => {
      const f = await fixture();
      await preferences.update(f.member, f.project.id, {
        assignment: false,
        emailAssignment: true,
        emailStatus: false,
      });
      const issue = await issues.create(f.owner, f.project.id, {
        title: 'Notify assignee',
        trackerId: f.tracker.id,
        assigneeId: f.membership.id,
      });
      const assigned = await db.notification.findFirstOrThrow({
        where: { issueId: issue.id, type: 'ASSIGNMENT' },
        include: { emailOutbox: true },
      });
      expect(assigned).toMatchObject({
        userId: f.member.id,
        inApp: false,
        emailOutbox: { status: 'PENDING' },
      });
      expect(
        await db.notification.count({ where: { issueId: issue.id, userId: f.owner.id } }),
      ).toBe(0);
      await issues.update(f.owner, f.project.id, issue.id, { status: 'in_progress' });
      const status = await db.notification.findFirstOrThrow({
        where: { issueId: issue.id, type: 'STATUS' },
        include: { emailOutbox: true },
      });
      expect(status).toMatchObject({ userId: f.member.id, inApp: true, emailOutbox: null });
      const inbox = new NotificationsController(db as PrismaService);
      expect((await inbox.list(f.member)).data.map((row) => row.id)).toEqual([status.id]);
      await expect(inbox.read(f.owner, status.id)).rejects.toMatchObject({ status: 404 });
      await inbox.read(f.member, status.id);
      expect((await inbox.list(f.member)).unreadCount).toBe(0);
      const job = assigned.emailOutbox!;
      const worker = new NotificationWorker(
        db as PrismaService,
        notifications,
        mail as unknown as MailService,
        new ConfigService() as ConfigService<Env, true>,
      );
      const sendsBefore = mail.send.mock.calls.length;
      await Promise.all([worker.deliver(job.id), worker.deliver(job.id)]);
      expect(mail.send.mock.calls.length - sendsBefore).toBe(1);
      expect(
        await db.notificationEmailOutbox.findUniqueOrThrow({ where: { id: job.id } }),
      ).toMatchObject({ status: 'SENT', attempts: 1 });
    });

    it('deduplicates mentions in real comments and preserves inactive membership attribution', async () => {
      const f = await fixture();
      const issue = await issues.create(f.member, f.project.id, {
        title: 'Historical attribution',
        trackerId: f.tracker.id,
        assigneeId: f.membership.id,
      });
      const collaboration = new CollaborationAccess(db as PrismaService);
      const comments = new CommentsService(collaboration);
      const worklogs = new WorklogsService(collaboration);
      const comment = await comments.create(
        f.member,
        f.project.id,
        issue.id,
        `[@Owner](mention:${f.owner.id}) [@Owner](mention:${f.owner.id}) [@Self](mention:${f.member.id})`,
      );
      await worklogs.create(f.member, f.project.id, issue.id, {
        startAt: '2026-02-01T01:00:00Z',
        endAt: '2026-02-01T02:00:00Z',
      });
      expect(
        await db.notification.count({
          where: { commentId: comment.id, type: 'MENTION', userId: f.owner.id },
        }),
      ).toBe(1);
      expect(
        await db.notification.count({ where: { commentId: comment.id, userId: f.member.id } }),
      ).toBe(0);
      await members.removeMember(f.owner, f.project.id, f.membership.id);
      const countBefore = await db.notification.count({
        where: { userId: f.member.id, repositoryId: f.project.id },
      });
      await issues.update(f.owner, f.project.id, issue.id, { status: 'in_progress' });
      expect(
        await db.notification.count({ where: { userId: f.member.id, repositoryId: f.project.id } }),
      ).toBe(countBefore);
      expect(
        await db.repositoryMember.findUniqueOrThrow({ where: { id: f.membership.id } }),
      ).toMatchObject({ userId: f.member.id, isActive: false });
      expect(await db.comment.findUniqueOrThrow({ where: { id: comment.id } })).toMatchObject({
        authorId: f.membership.id,
      });
      expect(
        await db.issueStatusHistory.count({
          where: { issueId: issue.id, changedById: f.membership.id },
        }),
      ).toBe(1);
      expect((await worklogs.list(f.owner, f.project.id, {})).totalMinutes).toBe(60);
      await expect(issues.get(f.member, f.project.id, issue.id)).rejects.toMatchObject({
        status: 403,
      });
      expect(
        (await new NotificationsController(db as PrismaService).list(f.member)).data,
      ).toHaveLength(0);
    });

    it('physically purges expired content/outbox without replaying events or touching other scopes and live email leases', async () => {
      const f = await fixture(),
        other = await fixture();
      const worker = new NotificationRetentionWorker(
        db as PrismaService,
        new ConfigService() as ConfigService<Env, true>,
      );
      const now = new Date('2026-11-24T06:00:00Z');
      const cutoff = new Date('2026-11-17T06:00:00Z');
      await preferences.update(f.member, f.project.id, { retentionDays: 7 });
      const create = (eventKey: string, extra = {}) =>
        db.notification.create({
          data: {
            userId: f.member.id,
            repositoryId: f.project.id,
            type: 'STATUS',
            eventKey,
            title: 'Expired content',
            message: 'No longer retained',
            createdAt: new Date(cutoff.getTime() - 1),
            ...extra,
          },
        });
      const expired = await create(randomUUID());
      const dismissed = await create(randomUUID(), { inApp: false });
      const boundary = await create(randomUUID(), { createdAt: cutoff });
      const pending = await create(randomUUID());
      const processing = await create(randomUUID());
      const otherUser = await create(randomUUID(), { userId: f.owner.id });
      const otherProject = await create(randomUUID(), { repositoryId: other.project.id });
      await db.notificationEmailOutbox.create({ data: { notificationId: pending.id } });
      await db.notificationEmailOutbox.create({
        data: {
          notificationId: processing.id,
          status: 'PROCESSING',
          leaseToken: randomUUID(),
          leaseUntil: new Date(now.getTime() + 120000),
        },
      });
      expect(await worker.cleanup(f.member.id, f.project.id, now)).toBe(3);
      expect(
        await db.notification.count({
          where: { id: { in: [expired.id, dismissed.id, pending.id] } },
        }),
      ).toBe(0);
      expect(
        await db.notificationEmailOutbox.count({ where: { notificationId: pending.id } }),
      ).toBe(0);
      expect(
        await db.notification.count({
          where: { id: { in: [boundary.id, processing.id, otherUser.id, otherProject.id] } },
        }),
      ).toBe(4);
      expect(
        await db.notificationReceipt.findUnique({
          where: { eventHash: notificationEventHash(expired.eventKey!) },
        }),
      ).not.toBeNull();
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Repository" WHERE id=${f.project.id} FOR UPDATE`;
        await enqueueNotification(tx, {
          userId: f.member.id,
          repositoryId: f.project.id,
          type: 'STATUS',
          eventKey: expired.eventKey!,
          title: 'Replay',
          message: 'Replay',
        });
      });
      expect(await db.notification.count({ where: { eventKey: expired.eventKey } })).toBe(0);
      await preferences.update(f.member, f.project.id, { retentionDays: null });
      expect(await worker.cleanup(f.member.id, f.project.id, new Date('2027-01-01'))).toBe(0);
      expect(await db.notification.findUnique({ where: { id: boundary.id } })).not.toBeNull();
    });

    it('schedules at 08:00 Vietnam, once per deadline stage, retains Paused and cancels terminal deadlines', async () => {
      const f = await fixture();
      await preferences.update(f.member, f.project.id, { emailDeadline: true });
      const issue = await issues.create(f.owner, f.project.id, {
        title: 'Deadline',
        trackerId: f.tracker.id,
        assigneeId: f.membership.id,
        endDate: '2026-10-02',
      });
      const where = { issueId: issue.id, type: 'DEADLINE' };
      await notifications.scheduleDeadlines(new Date('2026-10-01T00:59:59Z'));
      expect(await db.notification.count({ where })).toBe(0);
      await notifications.scheduleDeadlines(new Date('2026-10-01T01:00:00Z'));
      await notifications.scheduleDeadlines(new Date('2026-10-01T02:00:00Z'));
      expect(await db.notification.count({ where })).toBe(1);
      await issues.update(f.owner, f.project.id, issue.id, { status: 'paused' });
      expect(
        await db.notificationEmailOutbox.count({
          where: { notification: where, status: 'PENDING' },
        }),
      ).toBe(1);
      await notifications.scheduleDeadlines(new Date('2026-10-02T01:00:00Z'));
      await notifications.scheduleDeadlines(new Date('2026-10-03T01:00:00Z'));
      await notifications.scheduleDeadlines(new Date('2026-10-04T01:00:00Z'));
      expect(await db.notification.count({ where })).toBe(3);
      for (const status of ['done', 'verified', 'closed', 'rejected', 'canceled'] as const) {
        const terminal = await issues.create(f.owner, f.project.id, {
          title: status,
          trackerId: f.tracker.id,
          assigneeId: f.membership.id,
          endDate: '2026-10-02',
        });
        await notifications.scheduleDeadlines(new Date('2026-10-01T01:00:00Z'));
        await issues.update(f.owner, f.project.id, terminal.id, { status });
        expect(
          await db.notificationEmailOutbox.count({
            where: { notification: { issueId: terminal.id, type: 'DEADLINE' }, status: 'PENDING' },
          }),
        ).toBe(0);
        expect(
          await db.notificationEmailOutbox.count({
            where: { notification: { issueId: terminal.id, type: 'DEADLINE' }, status: 'CANCELED' },
          }),
        ).toBe(1);
      }
    });

    it.each(['KANBANGIT', 'GITHUB'] as const)(
      'soft-deletes %s issues as Owner only, preserving identifiers and time history',
      async (provider) => {
        const f = await fixture(provider);
        const parent = await issues.create(f.owner, f.project.id, {
          title: 'Parent',
          trackerId: f.tracker.id,
        });
        const child = await issues.create(f.member, f.project.id, {
          title: 'Child',
          trackerId: f.tracker.id,
          parentId: parent.id,
          endDate: '2026-10-02',
        });
        const collaboration = new CollaborationAccess(db as PrismaService);
        const worklogs = new WorklogsService(collaboration),
          comments = new CommentsService(collaboration);
        const comment = await comments.create(f.member, f.project.id, child.id, 'Keep history');
        await worklogs.create(f.member, f.project.id, child.id, {
          startAt: '2026-03-01T01:00:00Z',
          endAt: '2026-03-01T02:00:00Z',
        });
        if (provider === 'GITHUB')
          await db.issue.update({
            where: { id: child.id },
            data: {
              githubId: BigInt(Date.now()),
              number: 42,
              htmlUrl: 'https://github.com/example/test/issues/42',
            },
          });
        const before = await db.issue.findUniqueOrThrow({ where: { id: child.id } });
        const historyCount = await db.issueStatusHistory.count({ where: { issueId: child.id } });
        await notifications.scheduleDeadlines(new Date('2026-10-01T01:00:00Z'));
        await expect(deletion.remove(f.owner, f.project.id, parent.id)).rejects.toMatchObject({
          status: 409,
        });
        const other = await fixture();
        await expect(
          deletion.remove(other.owner, other.project.id, child.id),
        ).rejects.toMatchObject({ status: 404 });
        const emitBefore = realtime.emitIssueDeleted.mock.calls.length;
        await expect(deletion.remove(f.member, f.project.id, child.id)).rejects.toMatchObject({
          status: 403,
        });
        await db.repositoryMember.updateMany({
          where: { repositoryId: f.project.id, userId: f.member.id },
          data: { canDeleteIssues: true },
        });
        expect(await deletion.remove(f.member, f.project.id, child.id)).toEqual({ id: child.id });
        await deletion.remove(f.owner, f.project.id, child.id);
        expect(realtime.emitIssueDeleted.mock.calls.length - emitBefore).toBe(1);
        expect(await db.issue.findUniqueOrThrow({ where: { id: child.id } })).toMatchObject({
          deletedAt: expect.any(Date),
          issueCode: before.issueCode,
          githubId: before.githubId,
          number: before.number,
          htmlUrl: before.htmlUrl,
          state: before.state,
        });
        expect(await db.comment.findUniqueOrThrow({ where: { id: comment.id } })).toMatchObject({
          authorId: f.membership.id,
          content: 'Keep history',
        });
        expect(await db.issueStatusHistory.count({ where: { issueId: child.id } })).toBe(
          historyCount,
        );
        const report = await worklogs.list(f.owner, f.project.id, {});
        expect(report.totalMinutes).toBe(60);
        expect(report.data[0]).toMatchObject({ issueId: child.id, memberId: f.membership.id });
        await expect(issues.get(f.owner, f.project.id, child.id)).rejects.toMatchObject({
          status: 404,
        });
        await expect(
          issues.update(f.owner, f.project.id, child.id, { title: 'Hidden edit' }),
        ).rejects.toMatchObject({ status: 404 });
        const listed = await issues.list(f.owner, f.project.id, { page: 1, limit: 20 });
        expect(listed).toMatchObject({ pagination: { total: 1 } });
        expect(
          await db.notificationEmailOutbox.count({
            where: {
              notification: { issueId: child.id },
              status: { in: ['PENDING', 'PROCESSING'] },
            },
          }),
        ).toBe(0);
        if (provider === 'GITHUB')
          expect(
            await db.syncJob.count({
              where: { issueId: child.id, status: { in: ['PENDING', 'PROCESSING', 'RETRY_WAIT'] } },
            }),
          ).toBe(0);
        const deadlinesBefore = await db.notification.count({
          where: { issueId: child.id, type: 'DEADLINE' },
        });
        await notifications.scheduleDeadlines(new Date('2026-10-02T01:00:00Z'));
        expect(
          await db.notification.count({ where: { issueId: child.id, type: 'DEADLINE' } }),
        ).toBe(deadlinesBefore);
        await deletion.remove(f.owner, f.project.id, parent.id);
      },
    );
  },
);
