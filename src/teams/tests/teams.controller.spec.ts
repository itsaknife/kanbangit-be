import type { INestApplication } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';

import { Test } from '@nestjs/testing';

import cookieParser from 'cookie-parser';

import request from 'supertest';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../../access/services/access.service.js';

import { SessionService } from '../../auth/services/session.service.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { Prisma } from '../../generated/prisma/client.js';

import type { GithubService } from '../../github/services/github.service.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

import { TeamsController } from '../controllers/teams.controller.js';

import { TeamsService } from '../services/teams.service.js';

const projectId = '10000000-0000-4000-8000-000000000100';

const teamId = '10000000-0000-4000-8000-000000000200';

const memberId = '10000000-0000-4000-8000-000000000300';

const userId = '10000000-0000-4000-8000-000000000400';

const team = { id: teamId, repositoryId: projectId, name: 'Backend', members: [] };

describe('M7 Team HTTP and authorization', () => {
  let app: INestApplication;
  const prisma = {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    repository: { findUnique: vi.fn() },
    repositoryMember: { findUnique: vi.fn(), findMany: vi.fn() },
    team: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findFirstOrThrow: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    teamMember: { deleteMany: vi.fn(), createMany: vi.fn() },
    issue: { updateMany: vi.fn() },
  };
  const access = new AccessService({} as GithubService, prisma as unknown as PrismaService);
  const service = new TeamsService(prisma as unknown as PrismaService, access);
  const url = `/projects/${projectId}/teams`;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TeamsController],
      providers: [
        JwtAuthGuard,
        { provide: TeamsService, useValue: service },
        {
          provide: SessionService,
          useValue: {
            verify: vi.fn(async (token: string) => (token === 'valid' ? { id: userId } : null)),
          },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.resetAllMocks();
    prisma.$transaction.mockImplementation((fn: (tx: Prisma.TransactionClient) => unknown) =>
      fn(prisma as unknown as Prisma.TransactionClient),
    );
    prisma.repository.findUnique.mockResolvedValue({ id: projectId, githubId: null });
    prisma.repositoryMember.findUnique.mockResolvedValue({
      id: memberId,
      userId,
      role: 'OWNER',
      isActive: true,
    });
    prisma.repositoryMember.findMany.mockResolvedValue([{ id: memberId }]);
    prisma.team.findFirst.mockResolvedValue(team);
    prisma.team.findFirstOrThrow.mockResolvedValue(team);
    prisma.team.findMany.mockResolvedValue([team]);
    prisma.team.create.mockResolvedValue(team);
    prisma.team.update.mockResolvedValue(team);
    prisma.team.delete.mockResolvedValue(team);
    prisma.issue.updateMany.mockResolvedValue({ count: 2 });
  });

  // resetAllMocks also resets session verification; restore it independently.
  beforeEach(() => {
    const session = app.get(SessionService);
    vi.mocked(session.verify).mockImplementation(async (token) =>
      token === 'valid' ? ({ id: userId } as Awaited<ReturnType<SessionService['verify']>>) : null,
    );
  });

  it('requires a session for every route', async () => {
    const calls = [
      http().get(url),
      http().post(url),
      http().patch(`${url}/${teamId}`),
      http().delete(`${url}/${teamId}`),
      http().put(`${url}/${teamId}/members`),
    ];
    for (const call of calls) expect((await call).status).toBe(401);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('allows an active Member to list teams scoped to the project', async () => {
    prisma.repositoryMember.findUnique.mockResolvedValue({
      userId,
      role: 'MEMBER',
      isActive: true,
    });
    const response = await http().get(url).set('Cookie', 'session=valid');
    expect(response.status).toBe(200);
    expect(response.body).toEqual([team]);
    expect(prisma.team.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { repositoryId: projectId } }),
    );
    expect(
      (await http().get(`/repositories/${projectId}/teams`).set('Cookie', 'session=valid')).status,
    ).toBe(200);
  });

  it('rejects inactive and non-member readers', async () => {
    for (const member of [null, { userId, role: 'OWNER', isActive: false }]) {
      prisma.repositoryMember.findUnique.mockResolvedValue(member);
      expect((await http().get(url).set('Cookie', 'session=valid')).status).toBe(403);
    }
    expect(prisma.team.findMany).not.toHaveBeenCalled();
  });

  it('checks active Owner access inside every write transaction', async () => {
    for (const member of [
      null,
      { userId, role: 'MEMBER', isActive: true },
      { userId, role: 'OWNER', isActive: false },
    ]) {
      prisma.repositoryMember.findUnique.mockResolvedValue(member);
      const calls = [
        http().post(url).send({ name: 'Backend' }),
        http().patch(`${url}/${teamId}`).send({ name: 'API' }),
        http().delete(`${url}/${teamId}`),
        http().put(`${url}/${teamId}/members`).send({ memberIds: [] }),
      ];
      for (const call of calls)
        expect((await call.set('Cookie', 'session=valid')).status).toBe(403);
    }
    expect(prisma.team.create).not.toHaveBeenCalled();
    expect(prisma.team.update).not.toHaveBeenCalled();
    expect(prisma.team.delete).not.toHaveBeenCalled();
    expect(prisma.teamMember.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).toHaveBeenCalled();
  });

  it('creates a team with trimmed name and ignores injected scope and members', async () => {
    expect(
      (
        await http()
          .post(url)
          .set('Cookie', 'session=valid')
          .send({
            name: ' Backend ',
            description: 'API',
            repositoryId: 'other',
            memberIds: [memberId],
          })
      ).status,
    ).toBe(201);
    expect(prisma.team.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { repositoryId: projectId, name: 'Backend', description: 'API' },
      }),
    );
  });

  it('rejects invalid names and descriptions on create and update', async () => {
    for (const input of [
      { name: null },
      { name: '  ' },
      { name: 1 },
      { name: 'x'.repeat(81) },
      { description: 7 },
      { description: 'x'.repeat(5001) },
    ]) {
      expect(
        (
          await http()
            .post(url)
            .set('Cookie', 'session=valid')
            .send({ name: 'Backend', ...input })
        ).status,
      ).toBe(400);
      expect(
        (await http().patch(`${url}/${teamId}`).set('Cookie', 'session=valid').send(input)).status,
      ).toBe(400);
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('supports clearing a description and updates only editable fields', async () => {
    expect(
      (
        await http()
          .patch(`${url}/${teamId}`)
          .set('Cookie', 'session=valid')
          .send({ description: null, repositoryId: 'other' })
      ).status,
    ).toBe(200);
    expect(prisma.team.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: teamId, repositoryId: projectId },
        data: { name: undefined, description: null },
      }),
    );
  });

  it('maps duplicate team names to conflict on create and update', async () => {
    prisma.team.create.mockRejectedValue({ code: 'P2002' });
    prisma.team.update.mockRejectedValue({ code: 'P2002' });
    for (const call of [http().post(url), http().patch(`${url}/${teamId}`)]) {
      const response = await call.set('Cookie', 'session=valid').send({ name: 'Backend' });
      expect(response.status).toBe(409);
      expect(response.body.message).toBe('Tên Team đã được sử dụng trong Project');
    }
  });

  it('rejects missing and cross-project team IDs before mutating data', async () => {
    prisma.team.findFirst.mockResolvedValue(null);
    const calls = [
      http().patch(`${url}/${teamId}`).send({ name: 'API' }),
      http().delete(`${url}/${teamId}`),
      http().put(`${url}/${teamId}/members`).send({ memberIds: [] }),
    ];
    for (const call of calls) expect((await call.set('Cookie', 'session=valid')).status).toBe(404);
    expect(prisma.team.findFirst).toHaveBeenCalledWith({
      where: { id: teamId, repositoryId: projectId },
    });
    expect(prisma.team.update).not.toHaveBeenCalled();
    expect(prisma.issue.updateMany).not.toHaveBeenCalled();
    expect(prisma.teamMember.deleteMany).not.toHaveBeenCalled();
  });

  it('rejects malformed scope and team IDs', async () => {
    expect((await http().get('/projects/no/teams').set('Cookie', 'session=valid')).status).toBe(
      400,
    );
    for (const call of [
      http().patch(`${url}/no`),
      http().delete(`${url}/no`),
      http().put(`${url}/no/members`),
    ])
      expect((await call.set('Cookie', 'session=valid')).status).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects absent, null, malformed and duplicate member IDs', async () => {
    for (const input of [
      {},
      { memberIds: null },
      { memberIds: memberId },
      { memberIds: ['bad'] },
      { memberIds: [memberId, memberId] },
    ])
      expect(
        (await http().put(`${url}/${teamId}/members`).set('Cookie', 'session=valid').send(input))
          .status,
      ).toBe(400);
    expect(prisma.teamMember.deleteMany).not.toHaveBeenCalled();
  });

  it('rejects inactive, unknown and foreign members before changing the existing list', async () => {
    prisma.repositoryMember.findMany.mockResolvedValue([]);
    expect(
      (
        await http()
          .put(`${url}/${teamId}/members`)
          .set('Cookie', 'session=valid')
          .send({ memberIds: [memberId] })
      ).status,
    ).toBe(400);
    expect(prisma.repositoryMember.findMany).toHaveBeenCalledWith({
      where: { id: { in: [memberId] }, repositoryId: projectId, isActive: true },
      select: { id: true },
    });
    expect(prisma.teamMember.deleteMany).not.toHaveBeenCalled();
    expect(prisma.teamMember.createMany).not.toHaveBeenCalled();
  });

  it('replaces only the selected team memberships and preserves retained rows', async () => {
    const response = await http()
      .put(`${url}/${teamId}/members`)
      .set('Cookie', 'session=valid')
      .send({ memberIds: [memberId] });
    expect(response.status).toBe(200);
    expect(prisma.teamMember.deleteMany).toHaveBeenCalledWith({
      where: {
        teamId,
        repositoryId: projectId,
        repositoryMemberId: { notIn: [memberId] },
      },
    });
    expect(prisma.teamMember.createMany).toHaveBeenCalledWith({
      data: [{ teamId, repositoryId: projectId, repositoryMemberId: memberId }],
      skipDuplicates: true,
    });
  });

  it('allows an empty replacement to remove all members', async () => {
    prisma.repositoryMember.findMany.mockResolvedValue([]);
    expect(
      (
        await http()
          .put(`${url}/${teamId}/members`)
          .set('Cookie', 'session=valid')
          .send({ memberIds: [] })
      ).status,
    ).toBe(200);
    expect(prisma.teamMember.deleteMany).toHaveBeenCalledWith({
      where: { teamId, repositoryId: projectId, repositoryMemberId: { notIn: [] } },
    });
    expect(prisma.teamMember.createMany).not.toHaveBeenCalled();
  });

  it('unassigns issues before deleting the team in one owner transaction', async () => {
    const response = await http().delete(`${url}/${teamId}`).set('Cookie', 'session=valid');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ id: teamId });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.issue.updateMany).toHaveBeenCalledWith({
      where: { repoId: projectId, teamId },
      data: { teamId: null },
    });
    expect(prisma.team.delete).toHaveBeenCalledWith({
      where: { id: teamId, repositoryId: projectId },
    });
    expect(prisma.issue.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.team.delete.mock.invocationCallOrder[0],
    );
  });
});
