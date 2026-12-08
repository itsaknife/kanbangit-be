import 'reflect-metadata';

import { describe, it, expect, vi } from 'vitest';

import { plainToInstance } from 'class-transformer';

import { validate } from 'class-validator';

import type { User } from '../../generated/prisma/client.js';

import { AccountDeletionService } from '../services/account-deletion.service.js';

import { DeleteAccountDto } from '../dto/account-deletion.dto.js';

import { SessionService } from '../services/session.service.js';

import { Test } from '@nestjs/testing';

import { ValidationPipe } from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import request from 'supertest';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import { AccountDeletionController } from '../controllers/account-deletion.controller.js';

function fixture(owner = false) {
  const user = { id: 'u', login: 'account' } as User;
  const project = { id: 'p', displayName: 'Project', fullName: 'repo', connectedById: 'u' };
  const tx = {
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async (_query: TemplateStringsArray, ..._values: unknown[]) => 1),
    user: { findUniqueOrThrow: vi.fn(async () => user), update: vi.fn() },
    repository: {
      findMany: vi.fn(async () => (owner ? [project] : [])),
      update: vi.fn(),
      delete: vi.fn(),
    },
    repositoryMember: {
      findFirst: vi
        .fn()
        .mockResolvedValueOnce(owner ? { id: 'owner' } : null)
        .mockResolvedValue({ id: 'successor', userId: 'v', user: { id: 'v', login: 'member' } }),
      findMany: vi.fn(async () => [{ id: 'membership' }]),
      updateMany: vi.fn(),
      update: vi.fn(),
    },
    issue: { updateMany: vi.fn(), deleteMany: vi.fn() },
    teamMember: { deleteMany: vi.fn() },
    notification: { deleteMany: vi.fn() },
    notificationReceipt: { deleteMany: vi.fn() },
    notificationPreference: { deleteMany: vi.fn() },
    authIdentity: { deleteMany: vi.fn() },
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<void>, _options?: object) =>
      fn(tx),
    ),
  };
  return { user, tx, prisma, service: new AccountDeletionService(prisma as never) };
}

describe('Account deletion', () => {
  it('exposes plans only to authenticated users and validates DELETE before mutation/cookie clearing', async () => {
    const deletion = {
      plan: vi.fn(async () => []),
      remove: vi.fn(async () => ({ deleted: true })),
    };
    const module = await Test.createTestingModule({
      controllers: [AccountDeletionController],
      providers: [
        { provide: AccountDeletionService, useValue: deletion },
        { provide: ConfigService, useValue: new ConfigService({ NODE_ENV: 'production' }) },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: {
          switchToHttp: () => {
            getRequest: () => { headers: Record<string, string>; user?: object };
          };
        }) => {
          const req = context.switchToHttp().getRequest();
          req.user = { id: 'user', login: 'account' };
          return req.headers.authorization === 'test';
        },
      })
      .compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    try {
      const api = request(app.getHttpServer());
      expect((await api.get('/users/me/deletion-plan')).status).toBe(403);
      expect(
        (await api.delete('/users/me').send({ confirmation: 'account', projects: [] })).status,
      ).toBe(403);
      expect((await api.get('/users/me/deletion-plan').set('Authorization', 'test')).status).toBe(
        200,
      );
      const bad = await api
        .delete('/users/me')
        .set('Authorization', 'test')
        .send({ confirmation: 'account', projects: [{ projectId: 'foreign', action: 'BAD' }] });
      expect(bad.status).toBe(400);
      expect(bad.headers['set-cookie']).toBeUndefined();
      expect(deletion.remove).not.toHaveBeenCalled();
      const valid = await api
        .delete('/users/me')
        .set('Authorization', 'test')
        .send({ confirmation: 'account', projects: [] });
      expect(valid.status).toBe(200);
      expect(valid.body).toEqual({ deleted: true });
      expect(String(valid.headers['set-cookie'])).toContain('HttpOnly');
      expect(String(valid.headers['set-cookie'])).toContain('Secure');
      expect(String(valid.headers['set-cookie'])).toContain('SameSite=None');
    } finally {
      await app.close();
    }
  });
  it('anonymizes Member identity and revokes credentials without deleting shared work', async () => {
    const f = fixture();
    await expect(
      f.service.remove(f.user, { confirmation: 'account', projects: [] }),
    ).resolves.toEqual({ deleted: true });
    expect(f.tx.issue.deleteMany).not.toHaveBeenCalled();
    expect(f.tx.repository.delete).not.toHaveBeenCalled();
    expect(f.tx.authIdentity.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u' } });
    expect(f.tx.$executeRaw.mock.calls.map((call) => String(call[0]))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('AssistantConversation'),
        expect.stringContaining('AssistantHistoryPreference'),
        expect.stringContaining('AssistantAction'),
      ]),
    );
    expect(f.tx.notificationReceipt.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u' } });
    expect(f.tx.repositoryMember.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ userId: null, isActive: false }) }),
    );
    expect(f.tx.user.update).toHaveBeenCalledWith({
      where: { id: 'u' },
      data: {
        login: 'deleted-u',
        githubId: null,
        name: null,
        displayName: null,
        avatarUrl: '',
        customAvatarUrl: null,
        accessToken: null,
      },
    });
    expect(f.prisma.$transaction.mock.calls[0][1]).toMatchObject({
      isolationLevel: 'Serializable',
    });
  });
  it('transfers Owner and connector before revoking membership, keeping project data', async () => {
    const f = fixture(true);
    await f.service.remove(f.user, {
      confirmation: 'account',
      projects: [{ projectId: 'p', action: 'TRANSFER', successorId: 'successor' }],
    });
    expect(f.tx.repository.update).toHaveBeenCalledWith({
      where: { id: 'p' },
      data: { connectedById: 'v' },
    });
    expect(f.tx.repositoryMember.update).toHaveBeenCalledWith({
      where: { id: 'successor' },
      data: { role: 'OWNER' },
    });
    expect(f.tx.issue.deleteMany).not.toHaveBeenCalled();
  });
  it('deletes only explicitly selected local Project data after exact name confirmation', async () => {
    const f = fixture(true);
    await f.service.remove(f.user, {
      confirmation: 'account',
      projects: [{ projectId: 'p', action: 'DELETE', projectName: 'Project' }],
    });
    expect(f.tx.issue.updateMany).toHaveBeenCalledWith({
      where: { repoId: 'p' },
      data: { parentId: null },
    });
    expect(f.tx.issue.deleteMany).toHaveBeenCalledWith({ where: { repoId: 'p' } });
    expect(f.tx.repository.delete).toHaveBeenCalledWith({ where: { id: 'p' } });
  });
  it.each([
    'missing',
    'duplicate',
    'foreign',
    'wrong-confirmation',
    'wrong-project-name',
    'invalid-successor',
  ])('rejects %s without anonymizing the account', async (scenario) => {
    const f = fixture(true);
    const input: DeleteAccountDto = {
      confirmation: 'account',
      projects: [{ projectId: 'p', action: 'DELETE', projectName: 'Project' }],
    };
    if (scenario === 'missing') input.projects = [];
    if (scenario === 'duplicate') input.projects.push(input.projects[0]);
    if (scenario === 'foreign')
      input.projects.push({ projectId: 'foreign', action: 'DELETE', projectName: 'Other' });
    if (scenario === 'wrong-confirmation') input.confirmation = 'no';
    if (scenario === 'wrong-project-name') input.projects[0].projectName = 'no';
    if (scenario === 'invalid-successor') {
      input.projects = [{ projectId: 'p', action: 'TRANSFER', successorId: 'wrong' }];
      f.tx.repositoryMember.findFirst
        .mockReset()
        .mockResolvedValueOnce({ id: 'owner' })
        .mockResolvedValue(null);
    }
    await expect(f.service.remove(f.user, input)).rejects.toThrow();
    expect(f.tx.user.update).not.toHaveBeenCalled();
    expect(f.tx.authIdentity.deleteMany).not.toHaveBeenCalled();
  });
  it('maps serialization conflict to a retryable conflict without claiming success', async () => {
    const f = fixture();
    f.prisma.$transaction.mockRejectedValueOnce({ code: 'P2034' });
    await expect(
      f.service.remove(f.user, { confirmation: 'account', projects: [] }),
    ).rejects.toThrow('tải lại');
  });
  it('validates nested Project IDs and actions at the API boundary', async () => {
    expect(
      await validate(
        plainToInstance(DeleteAccountDto, {
          confirmation: 'a',
          projects: [{ projectId: 'bad', action: 'HACK' }],
        }),
      ),
    ).not.toHaveLength(0);
    expect(
      await validate(plainToInstance(DeleteAccountDto, { confirmation: 'a', projects: [] })),
    ).toHaveLength(0);
  });
  it('rejects old JWTs for tombstones while continuing to accept live accounts', async () => {
    const jwt = { verifyAsync: vi.fn(async () => ({ sub: 'u' })) };
    const prisma = {
      user: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ id: 'u', login: 'deleted-u' })
          .mockResolvedValueOnce({ id: 'u', login: 'active' }),
      },
    };
    const session = new SessionService(jwt as never, prisma as never);
    expect(await session.verify('old-jwt')).toBeNull();
    expect(await session.verify('active-jwt')).toMatchObject({ login: 'active' });
  });
});
