import 'reflect-metadata';

import { describe, it, expect, vi } from 'vitest';

import { ConfigService } from '@nestjs/config';

import { createHash } from 'node:crypto';

import { ProjectMembersService } from '../services/project-members.service.js';

import type { User } from '../../generated/prisma/client.js';

function fixture() {
  const previous = {
    id: 'invite',
    email: 'recipient@example.com',
    tokenHash: 'old-hash',
    invitedById: 'owner',
    status: 'PENDING',
    expiresAt: new Date(Date.now() + 86400000),
    updatedAt: new Date(Date.now() - 120000),
  };
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: 'project' }]),
    repository: {
      findUniqueOrThrow: vi.fn(async () => ({ providerType: 'KANBANGIT', name: 'Project' })),
    },
    repositoryMember: {
      findUnique: vi.fn(async () => ({ role: 'OWNER', isActive: true })),
      findFirst: vi.fn(async (): Promise<object | null> => null),
    },
    projectInvitation: {
      findFirst: vi.fn(async () => previous),
      update: vi.fn(async ({ data }: { data: { expiresAt: Date } }) => ({
        id: previous.id,
        email: previous.email,
        expiresAt: data.expiresAt,
        status: 'PENDING',
      })),
      updateMany: vi.fn(),
    },
  };
  const mail = { configured: true, send: vi.fn(async () => {}) };
  const prisma = {
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const service = new ProjectMembersService(
    prisma as never,
    mail as never,
    new ConfigService({ FRONTEND_URL: 'https://kanbangit.example' }) as never,
    {} as never,
  );
  return { service, tx, mail, previous };
}

describe('resend local Project invitation', () => {
  it('rotates the secret, extends expiry and sends a distinct email without returning the token', async () => {
    const f = fixture();
    const result = await f.service.resend(
      { id: 'owner', login: 'Owner' } as User,
      'project',
      'invite',
    );
    const update = f.tx.projectInvitation.update.mock.calls[0][0].data as unknown as {
      tokenHash: string;
      expiresAt: Date;
    };
    const send = f.mail.send.mock.calls[0] as unknown as string[];
    const token = /token=([a-f0-9]{64})/.exec(send[2])?.[1];
    expect(token).toBeDefined();
    expect(update.tokenHash).toBe(createHash('sha256').update(token!).digest('hex'));
    expect(update.tokenHash).not.toBe(f.previous.tokenHash);
    expect(+update.expiresAt - Date.now()).toBeGreaterThan(6.99 * 86400000);
    expect(send[3]).toContain(update.tokenHash);
    expect(result).not.toHaveProperty('tokenHash');
    expect(f.tx.projectInvitation.updateMany).not.toHaveBeenCalled();
  });
  it.each([
    'MEMBER',
    'INACTIVE',
    'GITHUB',
    'ACCEPTED',
    'REVOKED',
    'EXPIRED',
    'COOLDOWN',
    'ALREADY_MEMBER',
  ])('does not send for %s', async (reason) => {
    const f = fixture();
    if (reason === 'MEMBER')
      f.tx.repositoryMember.findUnique.mockResolvedValue({ role: 'MEMBER', isActive: true });
    if (reason === 'INACTIVE')
      f.tx.repositoryMember.findUnique.mockResolvedValue({ role: 'OWNER', isActive: false });
    if (reason === 'GITHUB')
      f.tx.repository.findUniqueOrThrow.mockResolvedValue({ providerType: 'GITHUB', name: 'Repo' });
    if (['ACCEPTED', 'REVOKED', 'EXPIRED'].includes(reason)) f.previous.status = reason;
    if (reason === 'COOLDOWN') f.previous.updatedAt = new Date();
    if (reason === 'ALREADY_MEMBER')
      f.tx.repositoryMember.findFirst.mockResolvedValue({ id: 'existing' });
    await expect(f.service.resend({ id: 'owner' } as User, 'project', 'invite')).rejects.toThrow();
    expect(f.mail.send).not.toHaveBeenCalled();
    expect(f.tx.projectInvitation.update).not.toHaveBeenCalled();
  });
  it('rejects a pending row whose deadline has passed', async () => {
    const f = fixture();
    f.previous.expiresAt = new Date(Date.now() - 1);
    await expect(f.service.resend({} as User, 'project', 'invite')).rejects.toThrow('hết hạn');
    expect(f.mail.send).not.toHaveBeenCalled();
  });
  it('restores the prior link after delivery failure only if this pending token is still current', async () => {
    const f = fixture();
    f.mail.send.mockRejectedValueOnce(new Error('provider failure'));
    await expect(f.service.resend({ id: 'owner' } as User, 'project', 'invite')).rejects.toThrow(
      'gửi lại',
    );
    expect(f.tx.projectInvitation.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'invite',
        projectId: 'project',
        status: 'PENDING',
        tokenHash: expect.not.stringMatching(/^old-hash$/),
      },
      data: {
        tokenHash: f.previous.tokenHash,
        expiresAt: f.previous.expiresAt,
        updatedAt: f.previous.updatedAt,
        invitedById: 'owner',
      },
    });
  });
});
