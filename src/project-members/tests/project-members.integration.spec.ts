import 'reflect-metadata';

import { createHash, randomUUID } from 'node:crypto';

import { existsSync, readFileSync, readdirSync } from 'node:fs';

import { Client } from 'pg';

import { parse } from 'dotenv';

import { PrismaPg } from '@prisma/adapter-pg';

import { ConfigService } from '@nestjs/config';

import { Test } from '@nestjs/testing';

import { ValidationPipe } from '@nestjs/common';
import type { ExecutionContext, INestApplication } from '@nestjs/common';

import request from 'supertest';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrismaClient } from '../../generated/prisma/client.js';
import type { User } from '../../generated/prisma/client.js';

import type { Env } from '../../config/types/env.types.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { MailService } from '../../mail/services/mail.service.js';

import { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import { ProjectMembersService } from '../services/project-members.service.js';

import {
  ProjectMembersController,
  ProjectUsersSearchController,
} from '../controllers/project-members.controller.js';

// Explicit opt-in. Apply migrations only to a random private schema, never deploy public migrations.
describe.skipIf(process.env.RUN_PROJECT_MEMBERS_DB_TESTS !== '1')(
  'M7 project members PostgreSQL + HTTP',
  { timeout: 30000 },
  () => {
    const schema = 'm7_members_test_' + randomUUID().replaceAll('-', '');
    let schemaCreated = false;
    let sql: Client, db: PrismaClient, service: ProjectMembersService, app: INestApplication;
    let owner: User,
      target: User,
      outsider: User,
      actor: User | undefined,
      projectId: string,
      foreignProjectId: string,
      githubProjectId: string;
    const mail = {
      configured: true,
      send: vi
        .fn<
          (
            to: string,
            subject: string,
            text: string,
            deliveryKey?: string,
            html?: string,
          ) => Promise<void>
        >()
        .mockResolvedValue(undefined),
    };
    const realtime = { refreshRepoAccess: vi.fn(async () => {}) };
    const createProject = async (name: string, github = false) => {
      const project = await db.repository.create({
        data: {
          name,
          fullName: name,
          connectedById: owner.id,
          providerType: github ? 'GITHUB' : 'KANBANGIT',
          ...(github ? { githubId: 777n, owner: owner.login, isPrivate: true } : {}),
          members: { create: { userId: owner.id, login: owner.login, role: 'OWNER' } },
        },
      });
      return project.id;
    };
    const pending = async (email = 'target@example.test', inProject = projectId) => {
      const invitation = await service.invite(owner, inProject, email);
      const text = mail.send.mock.calls.at(-1)![2];
      const token = /#token=([a-f0-9]{64})/.exec(text)![1];
      return { invitation, token };
    };
    const member = () =>
      db.repositoryMember.findUniqueOrThrow({
        where: { repositoryId_userId: { repositoryId: projectId, userId: target.id } },
      });

    beforeAll(async () => {
      const env = { ...(existsSync('.env') ? parse(readFileSync('.env')) : {}), ...process.env };
      if (!env.DATABASE_URL) throw Error('DATABASE_URL required for isolated schema tests');
      const ssl = env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false;
      sql = new Client({
        connectionString: env.DATABASE_URL,
        ssl,
        connectionTimeoutMillis: 10000,
        statement_timeout: 20000,
      });
      await sql.connect();
      const vector = (
        await sql.query<{ nspname: string }>(
          "SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector'",
        )
      ).rows[0]?.nspname;
      if (!vector || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(vector))
        throw Error('Existing vector extension required');
      await sql.query(`CREATE SCHEMA "${schema}"`);
      schemaCreated = true;
      await sql.query(`SET search_path TO "${schema}","${vector}"`);
      for (const name of readdirSync('prisma/migrations')
        .filter((n) => /^\d+_/.test(n))
        .sort()) {
        await sql.query(readFileSync(`prisma/migrations/${name}/migration.sql`, 'utf8'));
      }
      db = new PrismaClient({
        adapter: new PrismaPg(
          {
            connectionString: env.DATABASE_URL,
            ssl,
            options: `-c search_path=${schema},${vector}`,
          },
          { schema },
        ),
      });
      service = new ProjectMembersService(
        db as PrismaService,
        mail as unknown as MailService,
        new ConfigService({ FRONTEND_URL: 'http://localhost:3000' }) as ConfigService<Env, true>,
        realtime as unknown as RealtimeGateway,
      );
      // Vitest transforms omit Nest constructor metadata.
      for (const controller of [ProjectMembersController, ProjectUsersSearchController])
        Reflect.defineMetadata('design:paramtypes', [ProjectMembersService], controller);
      const module = await Test.createTestingModule({
        controllers: [ProjectMembersController, ProjectUsersSearchController],
        providers: [{ provide: ProjectMembersService, useValue: service }],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({
          canActivate(ctx: ExecutionContext) {
            ctx.switchToHttp().getRequest().user = actor;
            return Boolean(actor);
          },
        })
        .compile();
      app = module.createNestApplication();
      app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
      await app.init();
    }, 60000);
    afterAll(async () => {
      await app?.close();
      await db?.$disconnect();
      if (sql) {
        if (schemaCreated && /^m7_members_test_[0-9a-f]+$/.test(schema))
          await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await sql.end();
      }
    }, 60000);
    beforeEach(async () => {
      mail.configured = true;
      mail.send.mockReset();
      mail.send.mockResolvedValue(undefined);
      realtime.refreshRepoAccess.mockClear();
      const user = async (name: string) =>
        db.user.create({
          data: {
            login: name + randomUUID(),
            avatarUrl: '',
            identities: {
              create: {
                provider: 'GOOGLE',
                providerUserId: randomUUID(),
                email: `${name}@example.test`,
                emailVerified: true,
              },
            },
          },
        });
      owner = await user('owner');
      target = await user('target');
      outsider = await user('outsider');
      projectId = await createProject('Local ' + randomUUID());
      foreignProjectId = await createProject('Foreign ' + randomUUID());
      // Unique external ID shared by only this test's GitHub project.
      await db.repository.deleteMany({ where: { githubId: 777n } });
      githubProjectId = await createProject('GitHub ' + randomUUID(), true);
      actor = owner;
    });

    it('scopes search to an active local Owner and exposes only profile fields', async () => {
      const results = await service.searchUsers(owner, projectId, target.login);
      expect(results).toHaveLength(1);
      expect(Object.keys(results[0]).sort()).toEqual([
        'avatarUrl',
        'customAvatarUrl',
        'displayName',
        'id',
        'login',
        'name',
      ]);
      await expect(service.searchUsers(outsider, projectId, 'target')).rejects.toThrow();
      await expect(service.searchUsers(owner, githubProjectId, 'target')).rejects.toThrow();
    });
    it('direct-adds one member and one Vietnamese in-app project notice atomically', async () => {
      const row = await service.addMember(owner, projectId, target.id);
      expect(row).toMatchObject({ userId: target.id, role: 'MEMBER', isActive: true });
      const notices = await db.notification.findMany({
        where: { repositoryId: projectId, userId: target.id },
      });
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        type: 'PROJECT_MEMBER',
        issueId: null,
        commentId: null,
        inApp: true,
        title: 'Đã thêm bạn vào Project',
      });
      await expect(service.addMember(target, projectId, outsider.id)).rejects.toThrow();
      expect(await db.repositoryMember.count({ where: { repositoryId: projectId } })).toBe(2);
    });
    it('serializes duplicate direct additions and prevents adding Owner again', async () => {
      const results = await Promise.allSettled([
        service.addMember(owner, projectId, target.id),
        service.addMember(owner, projectId, target.id),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await db.notification.count({ where: { repositoryId: projectId } })).toBe(1);
      await expect(service.addMember(owner, projectId, owner.id)).rejects.toThrow();
    });
    it('preserves historical member and Team rows when removed, reusing ID on rejoin', async () => {
      const row = await service.addMember(owner, projectId, target.id);
      const team = await db.team.create({ data: { repositoryId: projectId, name: 'Team' } });
      await db.teamMember.create({
        data: { teamId: team.id, repositoryId: projectId, repositoryMemberId: row.id },
      });
      const tracker = await db.tracker.create({
        data: { repositoryId: projectId, name: 'Task', prefix: 'TASK', color: '#000000' },
      });
      const issue = await db.issue.create({
        data: {
          repoId: projectId,
          trackerId: tracker.id,
          issueCode: 'TASK-001',
          title: 'History',
          state: 'open',
          status: 'todo',
          assigneeId: row.id,
        },
      });
      await db.comment.create({
        data: { issueId: issue.id, authorId: row.id, content: 'Attribution' },
      });
      await db.worklog.create({
        data: {
          issueId: issue.id,
          memberId: row.id,
          startAt: new Date('2020-01-01T00:00:00Z'),
          endAt: new Date('2020-01-01T01:00:00Z'),
          durationMinutes: 60,
        },
      });
      await service.removeMember(owner, projectId, row.id);
      expect((await member()).isActive).toBe(false);
      expect(await db.teamMember.count({ where: { repositoryMemberId: row.id } })).toBe(1);
      expect(await db.comment.count({ where: { authorId: row.id } })).toBe(1);
      expect(await db.worklog.count({ where: { memberId: row.id } })).toBe(1);
      expect((await db.issue.findUniqueOrThrow({ where: { id: issue.id } })).assigneeId).toBe(
        row.id,
      );
      expect(realtime.refreshRepoAccess).toHaveBeenCalledWith(projectId);
      expect((await service.addMember(owner, projectId, target.id)).id).toBe(row.id);
    });
    it('allows only self leave for Member, rejects Owner leave/removal and cross-project removal', async () => {
      const row = await service.addMember(owner, projectId, target.id);
      await expect(service.removeMember(target, projectId, row.id)).rejects.toThrow();
      await expect(service.removeMember(owner, foreignProjectId, row.id)).rejects.toThrow();
      await expect(service.removeMember(owner, projectId)).rejects.toThrow();
      await service.removeMember(target, projectId);
      expect((await member()).isActive).toBe(false);
    });
    it('stores only token hash and emails the FE fragment link without leaking it in responses', async () => {
      const { invitation, token } = await pending();
      const row = await db.projectInvitation.findUniqueOrThrow({ where: { id: invitation.id } });
      expect(row.tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
      expect(invitation).not.toHaveProperty('tokenHash');
      expect(JSON.stringify(await service.listInvitations(owner, projectId))).not.toContain(token);
      expect(mail.send.mock.calls[0][2]).toContain(
        `http://localhost:3000/invitations/${projectId}/${invitation.id}#token=${token}`,
      );
      expect(mail.send.mock.calls[0][4]).toContain(
        `href="http://localhost:3000/invitations/${projectId}/${invitation.id}#token=${token}"`,
      );
      expect(mail.send.mock.calls[0][2]).toContain('giờ Việt Nam, UTC+7');
      expect(invitation).not.toHaveProperty('projectName');
      expect(mail.send.mock.calls[0][1]).toBe('Lời mời tham gia Project KanbanGit');
      expect(await db.repositoryMember.count({ where: { repositoryId: projectId } })).toBe(1);
    });
    it('refuses unconfigured mail before writes and revokes failed-delivery invitations', async () => {
      mail.configured = false;
      await expect(service.invite(owner, projectId, 'target@example.test')).rejects.toThrow();
      expect(await db.projectInvitation.count({ where: { projectId } })).toBe(0);
      mail.configured = true;
      mail.send.mockRejectedValueOnce(Error('private transport payload'));
      await expect(service.invite(owner, projectId, 'target@example.test')).rejects.toThrow(
        'Không thể gửi email',
      );
      expect(await db.projectInvitation.findFirstOrThrow({ where: { projectId } })).toMatchObject({
        status: 'REVOKED',
      });
    });
    it('prevents concurrent case-insensitive pending invitations', async () => {
      const results = await Promise.allSettled([
        service.invite(owner, projectId, 'target@example.test'),
        service.invite(owner, projectId, 'Target@example.test'),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await db.projectInvitation.count({ where: { projectId, status: 'PENDING' } })).toBe(1);
      expect(mail.send).toHaveBeenCalledTimes(1);
    });
    it('rejects nonowners, GitHub and invitations to active members', async () => {
      await expect(service.invite(target, projectId, 'new@example.test')).rejects.toThrow();
      await expect(service.invite(owner, githubProjectId, 'new@example.test')).rejects.toThrow();
      await service.addMember(owner, projectId, target.id);
      await expect(service.invite(owner, projectId, 'target@example.test')).rejects.toThrow();
      await expect(service.listInvitations(target, projectId)).rejects.toThrow();
    });
    it('accepts once, atomically adding membership and marking accepted without identity linking', async () => {
      const { invitation, token } = await pending();
      const row = await service.accept(target, projectId, invitation.id, token);
      expect(row).toMatchObject({ userId: target.id, isActive: true, role: 'MEMBER' });
      expect(
        await db.projectInvitation.findUniqueOrThrow({ where: { id: invitation.id } }),
      ).toMatchObject({
        status: 'ACCEPTED',
        acceptedById: target.id,
        acceptedAt: expect.any(Date),
      });
      expect(await db.authIdentity.count({ where: { userId: target.id } })).toBe(1);
      await expect(service.accept(target, projectId, invitation.id, token)).rejects.toThrow();
    });
    it('rejects wrong user, unverified email, case mismatch, wrong token and wrong project', async () => {
      const { invitation, token } = await pending();
      await expect(service.accept(outsider, projectId, invitation.id, token)).rejects.toThrow();
      await db.authIdentity.updateMany({
        where: { userId: target.id },
        data: { emailVerified: false },
      });
      await expect(service.accept(target, projectId, invitation.id, token)).rejects.toThrow();
      await db.authIdentity.updateMany({
        where: { userId: target.id },
        data: { emailVerified: true, email: 'Target@example.test' },
      });
      await expect(service.accept(target, projectId, invitation.id, token)).rejects.toThrow();
      await db.authIdentity.updateMany({
        where: { userId: target.id },
        data: { email: 'target@example.test' },
      });
      await expect(
        service.accept(target, projectId, invitation.id, '0'.repeat(64)),
      ).rejects.toThrow();
      await expect(
        service.accept(target, foreignProjectId, invitation.id, token),
      ).rejects.toThrow();
      expect(
        await db.repositoryMember.count({ where: { repositoryId: projectId, userId: target.id } }),
      ).toBe(0);
    });
    it('commits EXPIRED before rejecting acceptance/revoke, then permits a new invitation', async () => {
      const { invitation, token } = await pending();
      await db.projectInvitation.update({
        where: { id: invitation.id },
        data: { createdAt: new Date('2020-01-01'), expiresAt: new Date('2020-01-02') },
      });
      await expect(service.accept(target, projectId, invitation.id, token)).rejects.toThrow();
      expect(
        (await db.projectInvitation.findUniqueOrThrow({ where: { id: invitation.id } })).status,
      ).toBe('EXPIRED');
      const next = await pending();
      await db.projectInvitation.update({
        where: { id: next.invitation.id },
        data: { createdAt: new Date('2020-01-01'), expiresAt: new Date('2020-01-02') },
      });
      await expect(service.revoke(owner, projectId, next.invitation.id)).rejects.toThrow();
      expect(
        (await db.projectInvitation.findUniqueOrThrow({ where: { id: next.invitation.id } }))
          .status,
      ).toBe('EXPIRED');
    });
    it('permits only Owner revoke and prevents revoked acceptance', async () => {
      const { invitation, token } = await pending();
      await expect(service.revoke(target, projectId, invitation.id)).rejects.toThrow();
      expect(await service.revoke(owner, projectId, invitation.id)).toMatchObject({
        status: 'REVOKED',
      });
      await expect(service.accept(target, projectId, invitation.id, token)).rejects.toThrow();
      await expect(service.revoke(owner, projectId, invitation.id)).rejects.toThrow();
    });
    it('serializes concurrent acceptance into one membership and one success', async () => {
      const { invitation, token } = await pending();
      const results = await Promise.allSettled([
        service.accept(target, projectId, invitation.id, token),
        service.accept(target, projectId, invitation.id, token),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(
        await db.repositoryMember.count({ where: { repositoryId: projectId, userId: target.id } }),
      ).toBe(1);
    });
    it('serializes accept/revoke and direct-add/accept races without duplicating members', async () => {
      const first = await pending();
      await Promise.allSettled([
        service.accept(target, projectId, first.invitation.id, first.token),
        service.revoke(owner, projectId, first.invitation.id),
      ]);
      const state = await db.projectInvitation.findUniqueOrThrow({
        where: { id: first.invitation.id },
      });
      expect(['ACCEPTED', 'REVOKED']).toContain(state.status);
      expect(
        await db.repositoryMember.count({ where: { repositoryId: projectId, userId: target.id } }),
      ).toBe(state.status === 'ACCEPTED' ? 1 : 0);
      if (state.status === 'ACCEPTED') await service.removeMember(target, projectId);
      const second = await pending();
      await Promise.allSettled([
        service.addMember(owner, projectId, target.id),
        service.accept(target, projectId, second.invitation.id, second.token),
      ]);
      expect(
        await db.repositoryMember.count({
          where: { repositoryId: projectId, userId: target.id, isActive: true },
        }),
      ).toBe(1);
    });
    it('enforces pending-email partial uniqueness even outside the service', async () => {
      await pending();
      await expect(
        db.projectInvitation.create({
          data: {
            projectId,
            invitedById: owner.id,
            email: 'TARGET@example.test',
            tokenHash: 'f'.repeat(64),
            expiresAt: new Date(Date.now() + 100000),
          },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('rolls back membership when its notification or invitation transition fails', async () => {
      await sql.query(
        `CREATE FUNCTION reject_member_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test notification failure'; END $$`,
      );
      await sql.query(
        `CREATE TRIGGER reject_member_notice BEFORE INSERT ON "Notification" FOR EACH ROW EXECUTE FUNCTION reject_member_notice()`,
      );
      try {
        await expect(service.addMember(owner, projectId, target.id)).rejects.toThrow();
        expect(
          await db.repositoryMember.count({
            where: { repositoryId: projectId, userId: target.id },
          }),
        ).toBe(0);
      } finally {
        await sql.query(`DROP TRIGGER reject_member_notice ON "Notification"`);
        await sql.query(`DROP FUNCTION reject_member_notice()`);
      }
      const { invitation, token } = await pending();
      await sql.query(
        `CREATE FUNCTION reject_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='ACCEPTED' THEN RAISE EXCEPTION 'test acceptance failure'; END IF; RETURN NEW; END $$`,
      );
      await sql.query(
        `CREATE TRIGGER reject_acceptance BEFORE UPDATE ON "ProjectInvitation" FOR EACH ROW EXECUTE FUNCTION reject_acceptance()`,
      );
      try {
        await expect(service.accept(target, projectId, invitation.id, token)).rejects.toThrow();
        expect(
          await db.repositoryMember.count({
            where: { repositoryId: projectId, userId: target.id },
          }),
        ).toBe(0);
        expect(
          (await db.projectInvitation.findUniqueOrThrow({ where: { id: invitation.id } })).status,
        ).toBe('PENDING');
      } finally {
        await sql.query(`DROP TRIGGER reject_acceptance ON "ProjectInvitation"`);
        await sql.query(`DROP FUNCTION reject_acceptance()`);
      }
    });
    it('validates HTTP DTOs, authentication, and literal members/me route', async () => {
      actor = undefined;
      await request(app.getHttpServer())
        .get(`/users/search?projectId=${projectId}&q=target`)
        .expect(403);
      actor = owner;
      await request(app.getHttpServer()).get('/users/search?q=target').expect(400);
      await request(app.getHttpServer())
        .post(`/projects/${projectId}/members`)
        .send({ userId: 'bad' })
        .expect(400);
      const { invitation } = await pending();
      actor = target;
      await request(app.getHttpServer())
        .post(`/projects/${projectId}/invitations/${invitation.id}/accept`)
        .send({})
        .expect(400);
      actor = owner;
      await service.addMember(owner, projectId, target.id);
      actor = target;
      await request(app.getHttpServer()).delete(`/projects/${projectId}/members/me`).expect(200);
      expect((await member()).isActive).toBe(false);
    });
  },
);
