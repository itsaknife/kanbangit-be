import 'reflect-metadata';

import { describe, it, expect, vi } from 'vitest';

import { Test } from '@nestjs/testing';

import { ValidationPipe } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

import request from 'supertest';

import { RepositoriesService } from '../services/repositories.service.js';

import { RepositoriesController } from '../controllers/repositories.controller.js';

import { ProjectsController } from '../controllers/projects.controller.js';

import { AccessService } from '../../access/services/access.service.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User } from '../../generated/prisma/client.js';

const projectId = '11111111-1111-4111-8111-111111111111';

const targetId = '22222222-2222-4222-8222-222222222222';

const actor = { id: 'owner', login: 'owner' } as User;

function fixture(providerType = 'KANBANGIT') {
  const project = {
    id: projectId,
    providerType,
    displayName: 'Internal name' as string | null,
    fullName: 'owner/repo',
    connectedById: 'owner',
  };
  const people = [
    {
      id: 'owner-member',
      repositoryId: projectId,
      userId: 'owner' as string | null,
      role: 'OWNER',
      canDeleteIssues: false,
      isActive: true,
      user: { id: 'owner', login: 'owner' } as { id: string; login: string } | null,
    },
    {
      id: targetId,
      repositoryId: projectId,
      userId: 'successor',
      role: 'MEMBER',
      canDeleteIssues: false,
      isActive: true,
      user: { id: 'successor', login: 'successor' },
    },
  ];
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: projectId }]),
    repository: {
      findUniqueOrThrow: vi.fn(async () => project),
      update: vi.fn(async ({ data }) => Object.assign(project, data)),
    },
    repositoryMember: {
      findMany: vi.fn(async ({ where }) =>
        people.filter(
          (member) =>
            where.id.in.includes(member.id) &&
            member.repositoryId === where.repositoryId &&
            member.role === where.role &&
            member.isActive &&
            member.userId !== null,
        ),
      ),
      findUnique: vi.fn(
        async ({ where }) =>
          people.find(
            (member) =>
              member.repositoryId === where.repositoryId_userId.repositoryId &&
              member.userId === where.repositoryId_userId.userId,
          ) ?? null,
      ),
      findFirst: vi.fn(
        async ({ where }) =>
          people.find(
            (member) =>
              member.id === where.id &&
              member.repositoryId === where.repositoryId &&
              member.isActive &&
              member.role === where.role &&
              member.userId !== null &&
              member.userId !== where.userId.not,
          ) ?? null,
      ),
      updateMany: vi.fn(async ({ where, data }) => {
        if (typeof data.canDeleteIssues === 'boolean' && where.id) {
          const matched = people.filter(
            (member) =>
              where.id.in.includes(member.id) && member.repositoryId === where.repositoryId,
          );
          matched.forEach((member) => Object.assign(member, data));
          return { count: matched.length };
        }
        people
          .filter((member) => member.role === 'OWNER')
          .forEach((member) => {
            member.role = 'MEMBER';
          });
      }),
      update: vi.fn(async ({ where, data }) =>
        Object.assign(
          people.find((member) => member.id === where.id)!,
          data,
        ),
      ),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (operation) => {
      const snapshot = people.map((member) => ({ ...member })),
        connector = project.connectedById;
      try {
        return await operation(tx);
      } catch (error) {
        people.forEach((member, index) => {
          Object.assign(member, snapshot[index]);
        });
        project.connectedById = connector;
        throw error;
      }
    }),
  };
  const github = { transfer: vi.fn() };
  const access = new AccessService(github as never, prisma as unknown as PrismaService);
  const members = { permissionsChanged: vi.fn(), list: vi.fn(async () => people) };
  const service = new RepositoriesService(
    prisma as unknown as PrismaService,
    github as never,
    access,
    {} as never,
    members as never,
  );
  return { project, people, tx, prisma, service, github, members };
}

describe('Member issue deletion grants', () => {
  it.each(['GITHUB', 'KANBANGIT'])(
    'saves mixed grants in one locked transaction for %s',
    async (provider) => {
      const f = fixture(provider);
      f.people.push({ ...f.people[1], id: 'third', userId: 'third', canDeleteIssues: true });
      await f.service.setIssueDeletePermissions(actor, projectId, [
        { memberId: targetId, canDeleteIssues: true },
        { memberId: 'third', canDeleteIssues: false },
      ]);
      expect(f.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(f.tx.$queryRaw).toHaveBeenCalled();
      expect(f.people.slice(1).map((m) => m.canDeleteIssues)).toEqual([true, false]);
      expect(f.members.permissionsChanged).toHaveBeenCalledTimes(1);
    },
  );
  it('validates the entire batch before writing and rejects Members and duplicate IDs', async () => {
    const f = fixture();
    await expect(
      f.service.setIssueDeletePermissions(actor, projectId, [
        { memberId: targetId, canDeleteIssues: true },
        { memberId: 'foreign', canDeleteIssues: false },
      ]),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      f.service.setIssueDeletePermissions(actor, projectId, [
        { memberId: targetId, canDeleteIssues: true },
        { memberId: targetId, canDeleteIssues: false },
      ]),
    ).rejects.toMatchObject({ status: 400 });
    f.people[0].role = 'MEMBER';
    await expect(
      f.service.setIssueDeletePermissions(actor, projectId, [
        { memberId: targetId, canDeleteIssues: true },
      ]),
    ).rejects.toMatchObject({ status: 403 });
    expect(f.tx.repositoryMember.updateMany).not.toHaveBeenCalled();
    expect(f.members.permissionsChanged).not.toHaveBeenCalled();
  });
  it('rolls back all grants when a grouped write fails', async () => {
    const f = fixture();
    f.people.push({ ...f.people[1], id: 'third', userId: 'third', canDeleteIssues: true });
    const write = f.tx.repositoryMember.updateMany.getMockImplementation()!;
    f.tx.repositoryMember.updateMany
      .mockImplementationOnce(write)
      .mockRejectedValueOnce(Error('write failed'));
    await expect(
      f.service.setIssueDeletePermissions(actor, projectId, [
        { memberId: targetId, canDeleteIssues: true },
        { memberId: 'third', canDeleteIssues: false },
      ]),
    ).rejects.toThrow('write failed');
    expect(f.people.slice(1).map((m) => m.canDeleteIssues)).toEqual([false, true]);
    expect(f.members.permissionsChanged).not.toHaveBeenCalled();
  });
  it('enforces active Owner access and strict HTTP validation on outbound sync settings', async () => {
    const f = fixture('GITHUB');
    vi.spyOn(f.service, 'get').mockImplementation(async () => f.project as never);
    const module = await Test.createTestingModule({
      controllers: [ProjectsController],
      providers: [
        { provide: RepositoriesService, useValue: f.service },
        { provide: PrismaService, useValue: f.prisma },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context.switchToHttp().getRequest();
          req.user = req.headers.authorization === 'outsider' ? { id: 'outsider' } : actor;
          return Boolean(req.headers.authorization);
        },
      })
      .compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    try {
      const api = request(app.getHttpServer()),
        url = `/projects/${projectId}/github-sync`;
      expect((await api.patch(url).send({ enabled: false })).status).toBe(403);
      expect(
        (await api.patch(url).set('Authorization', 'outsider').send({ enabled: false })).status,
      ).toBe(403);
      for (const body of [
        {},
        { enabled: 'false' },
        { enabled: null },
        { enabled: 0 },
        { enabled: false, role: 'OWNER' },
      ])
        expect((await api.patch(url).set('Authorization', 'owner').send(body)).status).toBe(400);
      expect(
        (
          await api
            .patch('/projects/bad/github-sync')
            .set('Authorization', 'owner')
            .send({ enabled: false })
        ).status,
      ).toBe(400);
      expect(f.tx.repository.update).not.toHaveBeenCalled();
      for (const enabled of [false, true]) {
        const response = await api.patch(url).set('Authorization', 'owner').send({ enabled });
        expect(response.status).toBe(200);
        expect(response.body.githubSyncEnabled).toBe(enabled);
      }
      f.people[0].role = 'MEMBER';
      expect(
        (await api.patch(url).set('Authorization', 'owner').send({ enabled: false })).status,
      ).toBe(403);
      f.people[0].role = 'OWNER';
      f.people[0].isActive = false;
      expect(
        (await api.patch(url).set('Authorization', 'owner').send({ enabled: false })).status,
      ).toBe(403);
      f.people[0].isActive = true;
      f.project.providerType = 'KANBANGIT';
      expect(
        (await api.patch(url).set('Authorization', 'owner').send({ enabled: false })).status,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });
  it('validates authentication, UUIDs and a strict boolean on the permission endpoint', async () => {
    const f = fixture();
    const module = await Test.createTestingModule({
      controllers: [ProjectsController],
      providers: [
        { provide: RepositoriesService, useValue: f.service },
        { provide: PrismaService, useValue: f.prisma },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context.switchToHttp().getRequest();
          req.user = actor;
          return req.headers.authorization === 'owner';
        },
      })
      .compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    try {
      const api = request(app.getHttpServer()),
        url = `/projects/${projectId}/members/${targetId}/permissions`;
      expect((await api.patch(url).send({ canDeleteIssues: true })).status).toBe(403);
      for (const body of [
        {},
        { canDeleteIssues: 'true' },
        { canDeleteIssues: null },
        { canDeleteIssues: 1 },
        { canDeleteIssues: true, role: 'OWNER' },
      ]) {
        expect((await api.patch(url).set('Authorization', 'owner').send(body)).status).toBe(400);
      }
      expect(
        (
          await api
            .patch(`/projects/${projectId}/members/bad/permissions`)
            .set('Authorization', 'owner')
            .send({ canDeleteIssues: true })
        ).status,
      ).toBe(400);
      expect(f.tx.repositoryMember.update).not.toHaveBeenCalled();
      const batchUrl = `/projects/${projectId}/members/permissions`;
      expect(
        (
          await api
            .patch(batchUrl)
            .send({ changes: [{ memberId: targetId, canDeleteIssues: true }] })
        ).status,
      ).toBe(403);
      for (const changes of [
        [],
        null,
        [{ memberId: targetId, canDeleteIssues: 'true' }],
        [{ memberId: 'bad', canDeleteIssues: true }],
        [null],
        [{ memberId: targetId, canDeleteIssues: true, role: 'OWNER' }],
        [
          { memberId: targetId, canDeleteIssues: true },
          { memberId: targetId, canDeleteIssues: false },
        ],
      ]) {
        expect(
          (await api.patch(batchUrl).set('Authorization', 'owner').send({ changes })).status,
        ).toBe(400);
      }
      const batchResponse = await api
        .patch(batchUrl)
        .set('Authorization', 'owner')
        .send({ changes: [{ memberId: targetId, canDeleteIssues: false }] });
      expect(batchResponse.status).toBe(200);
      expect(
        batchResponse.body.find((m: { id: string }) => m.id === targetId).canDeleteIssues,
      ).toBe(false);
      expect(
        (await api.patch(url).set('Authorization', 'owner').send({ canDeleteIssues: true })).status,
      ).toBe(200);
      f.people[0].role = 'MEMBER';
      expect(
        (await api.patch(url).set('Authorization', 'owner').send({ canDeleteIssues: false }))
          .status,
      ).toBe(403);
    } finally {
      await app.close();
    }
  });
  it.each(['GITHUB', 'KANBANGIT'])(
    'allows the active Owner to grant and revoke in %s',
    async (provider) => {
      const f = fixture(provider);
      for (const enabled of [true, false]) {
        await f.service.setIssueDeletePermission(actor, projectId, targetId, enabled);
        expect(f.tx.repositoryMember.update).toHaveBeenLastCalledWith({
          where: { id: targetId },
          data: { canDeleteIssues: enabled },
        });
        expect(f.tx.$queryRaw).toHaveBeenCalled();
      }
      expect(f.members.permissionsChanged).toHaveBeenCalledTimes(2);
      expect(f.people.map((m) => m.role)).toEqual(['OWNER', 'MEMBER']);
    },
  );
  it.each(['member', 'inactive', 'outsider'])('rejects unauthorized actor %s', async (reason) => {
    const f = fixture();
    if (reason === 'member') f.people[0].role = 'MEMBER';
    if (reason === 'inactive') f.people[0].isActive = false;
    await expect(
      f.service.setIssueDeletePermission(
        reason === 'outsider' ? ({ id: 'outsider' } as User) : actor,
        projectId,
        targetId,
        true,
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(f.tx.repositoryMember.update).not.toHaveBeenCalled();
    expect(f.members.permissionsChanged).not.toHaveBeenCalled();
  });
  it.each(['owner', 'inactive', 'unlinked', 'foreign'])(
    'rejects invalid target %s',
    async (reason) => {
      const f = fixture(),
        target = f.people[1];
      if (reason === 'owner') target.role = 'OWNER';
      if (reason === 'inactive') target.isActive = false;
      if (reason === 'unlinked') target.userId = null;
      if (reason === 'foreign') target.repositoryId = 'other';
      await expect(
        f.service.setIssueDeletePermission(actor, projectId, targetId, true),
      ).rejects.toMatchObject({ status: 400 });
      expect(f.tx.repositoryMember.update).not.toHaveBeenCalled();
    },
  );
});

describe('M8 ownership transfer confirmation', () => {
  it.each(['', 'owner/repo', 'internal name', 'Internal name ', undefined])(
    'rejects mismatched or missing confirmation %s before role writes',
    async (confirmation) => {
      const f = fixture();
      await expect(
        f.service.transferOwner(actor, projectId, targetId, confirmation as string),
      ).rejects.toMatchObject({ status: 400 });
      expect(f.tx.repositoryMember.updateMany).not.toHaveBeenCalled();
      expect(f.tx.repository.update).not.toHaveBeenCalled();
      expect(f.tx.$queryRaw).toHaveBeenCalled();
    },
  );
  it.each(['KANBANGIT', 'GITHUB'])(
    'transfers only internal ownership and connector atomically for %s',
    async (provider) => {
      const f = fixture(provider);
      await expect(
        f.service.transferOwner(actor, projectId, targetId, 'Internal name'),
      ).resolves.toHaveProperty('message');
      expect(f.people.map((member) => member.role)).toEqual(['MEMBER', 'OWNER']);
      expect(f.project.connectedById).toBe('successor');
      expect(f.github.transfer).not.toHaveBeenCalled();
      await expect(
        f.service.transferOwner(actor, projectId, targetId, 'Internal name'),
      ).rejects.toMatchObject({ status: 403 });
    },
  );
  it('uses fullName only when displayName is null and rejects a stale project name', async () => {
    const f = fixture();
    f.project.displayName = 'Renamed';
    await expect(
      f.service.transferOwner(actor, projectId, targetId, 'Internal name'),
    ).rejects.toMatchObject({ status: 400 });
    f.project.displayName = null;
    await f.service.transferOwner(actor, projectId, targetId, 'owner/repo');
    expect(f.people[1].role).toBe('OWNER');
  });
  it.each(['self', 'inactive', 'unlinked', 'other-project', 'owner', 'deleted'])(
    'rejects an invalid successor: %s',
    async (reason) => {
      const f = fixture(),
        target = f.people[1];
      if (reason === 'inactive') target.isActive = false;
      if (reason === 'unlinked') {
        target.userId = null;
        target.user = null;
      }
      if (reason === 'other-project') target.repositoryId = 'other';
      if (reason === 'owner') target.role = 'OWNER';
      if (reason === 'deleted') target.user!.login = 'deleted-successor';
      await expect(
        f.service.transferOwner(
          actor,
          projectId,
          reason === 'self' ? 'owner-member' : targetId,
          'Internal name',
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(f.tx.repositoryMember.updateMany).not.toHaveBeenCalled();
    },
  );
  it.each(['member', 'inactive', 'nonmember'])(
    'requires the actor to be an active Owner: %s',
    async (reason) => {
      const f = fixture();
      if (reason === 'member') f.people[0].role = 'MEMBER';
      if (reason === 'inactive') f.people[0].isActive = false;
      await expect(
        f.service.transferOwner(
          reason === 'nonmember' ? ({ id: 'stranger' } as User) : actor,
          projectId,
          targetId,
          'Internal name',
        ),
      ).rejects.toMatchObject({ status: 403 });
      expect(f.tx.repositoryMember.updateMany).not.toHaveBeenCalled();
    },
  );
  it('propagates failures inside the transaction without committing changed roles', async () => {
    const f = fixture();
    f.tx.repository.update.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(
      f.service.transferOwner(actor, projectId, targetId, 'Internal name'),
    ).rejects.toThrow('database unavailable');
    expect(f.people.map((member) => member.role)).toEqual(['OWNER', 'MEMBER']);
    expect(f.project.connectedById).toBe('owner');
  });
  it.each(['/projects', '/repositories'])(
    'requires authentication, UUIDs and confirmation on %s',
    async (base) => {
      const f = fixture();
      const module = await Test.createTestingModule({
        controllers: [ProjectsController, RepositoriesController],
        providers: [
          { provide: RepositoriesService, useValue: f.service },
          { provide: PrismaService, useValue: f.prisma },
        ],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({
          canActivate(context: ExecutionContext) {
            const req = context.switchToHttp().getRequest();
            req.user = actor;
            return req.headers.authorization === 'owner';
          },
        })
        .compile();
      const app = module.createNestApplication();
      app.useGlobalPipes(
        new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
      );
      await app.init();
      try {
        const api = request(app.getHttpServer()),
          url = `${base}/${projectId}/owner`;
        expect(
          (await api.patch(url).send({ memberId: targetId, confirmation: 'Internal name' })).status,
        ).toBe(403);
        for (const body of [
          { memberId: targetId },
          { memberId: targetId, confirmation: 123 },
          { memberId: 'bad', confirmation: 'Internal name' },
          { memberId: targetId, confirmation: 'wrong' },
        ])
          expect((await api.patch(url).set('Authorization', 'owner').send(body)).status).toBe(400);
        expect(
          (
            await api
              .patch(`${base}/bad/owner`)
              .set('Authorization', 'owner')
              .send({ memberId: targetId, confirmation: 'Internal name' })
          ).status,
        ).toBe(400);
        expect(f.tx.repositoryMember.updateMany).not.toHaveBeenCalled();
        expect(
          (
            await api
              .patch(url)
              .set('Authorization', 'owner')
              .send({ memberId: targetId, confirmation: 'Internal name' })
          ).status,
        ).toBe(200);
        expect(f.project.connectedById).toBe('successor');
      } finally {
        await app.close();
      }
    },
  );
});
