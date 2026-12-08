import { describe, it, expect, vi } from 'vitest';

import { NotificationsController } from '../controllers/notifications.controller.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

import type { User } from '../../generated/prisma/client.js';

import { WebhooksService } from '../../webhooks/services/webhooks.service.js';

import { ConfigService } from '@nestjs/config';

const user = { id: 'user' } as User;

function fixture() {
  const db = {
    repositoryMember: {
      findFirst: vi.fn(async (): Promise<{ id: string } | null> => ({ id: 'member' })),
      findMany: vi.fn(async () => [{ repositoryId: 'p1' }, { repositoryId: 'p2' }]),
    },
    notification: {
      findMany: vi.fn(async (_query: { where: Record<string, unknown> }) => []),
      count: vi.fn(async () => 0),
      updateMany: vi.fn(async () => ({ count: 1 })),
      groupBy: vi.fn(async () => [{ repositoryId: 'p1', _count: { _all: 4 } }]),
    },
    issue: { findMany: vi.fn(async () => []) },
  };
  return { db, controller: new NotificationsController(db as unknown as PrismaService) };
}

describe('Project notification scope', () => {
  it('denies scoped bulk mutations after Project access is revoked', async () => {
    const { db, controller } = fixture();
    db.repositoryMember.findFirst.mockResolvedValue(null);
    await expect(controller.readAll(user, 'p1')).rejects.toThrow();
    await expect(controller.removeMany(user, { scope: 'ALL', projectId: 'p1' })).rejects.toThrow();
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });
  it('filters in SQL before the inbox limit and uses identical recipient filters for unread counts', async () => {
    const { db, controller } = fixture();
    await controller.list(user, 'p2');
    const where = db.notification.findMany.mock.calls[0][0].where;
    expect(where.repositoryId).toEqual({ in: ['p2'] });
    expect(where.userId).toBe('user');
    expect(db.notification.count).toHaveBeenCalledWith({ where: { ...where, readAt: null } });
    await controller.list(user, 'foreign');
    expect(db.notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ repositoryId: { in: [] } }) }),
    );
  });
  it('counts all eligible unread notifications per active Project in one aggregate, without the inbox limit', async () => {
    const { db, controller } = fixture();
    expect(await controller.counts(user)).toEqual({ p1: 4 });
    expect(db.notification.groupBy).toHaveBeenCalledWith({
      by: ['repositoryId'],
      where: expect.objectContaining({
        userId: 'user',
        inApp: true,
        readAt: null,
        repositoryId: { in: ['p1', 'p2'] },
        OR: expect.any(Array),
      }),
      _count: { _all: true },
    });
    expect(db.notification.findMany).not.toHaveBeenCalled();
  });
  it('scopes bulk read/dismiss to current user and the selected project', async () => {
    const { db, controller } = fixture();
    await controller.readAll(user, 'p1');
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user', repositoryId: 'p1', readAt: null },
      data: { readAt: expect.any(Date) },
    });
    await controller.removeMany(user, { scope: 'ALL', projectId: 'p1' });
    expect(db.notification.updateMany).toHaveBeenLastCalledWith({
      where: { userId: 'user', repositoryId: 'p1', inApp: true },
      data: { inApp: false },
    });
    await controller.removeMany(user, { scope: 'SELECTED', projectId: 'p2', ids: ['selected'] });
    expect(db.notification.updateMany).toHaveBeenLastCalledWith({
      where: { userId: 'user', repositoryId: 'p2', inApp: true, id: { in: ['selected'] } },
      data: { inApp: false },
    });
  });
});

describe('outbound pause preserves inbound webhooks', () => {
  it('still applies and records a signed-handler event for a paused Project', async () => {
    const tx = {
      $queryRaw: vi.fn(),
      webhookEvent: { findUnique: vi.fn(async () => null), create: vi.fn() },
      issue: { findFirst: vi.fn(async () => null) },
    };
    const db = {
      repository: {
        findUnique: vi.fn(async () => ({
          id: 'project',
          fullName: 'owner/repo',
          githubSyncEnabled: false,
        })),
      },
      $transaction: vi.fn(async (action: (client: typeof tx) => unknown) => action(tx)),
    };
    const issues = { applyWebhook: vi.fn(), publishGithub: vi.fn() };
    const service = new WebhooksService(
      new ConfigService({ GITHUB_WEBHOOK_SECRET: 'test-only' }) as never,
      db as never,
      issues as never,
    );
    await service.handle(
      'issues',
      {
        action: 'edited',
        repository: { id: 1 },
        issue: {
          id: 2,
          number: 3,
          title: 'Remote change',
          state: 'open',
          labels: [],
          updated_at: '2026-11-30T01:00:00Z',
          created_at: '2026-11-01T01:00:00Z',
        },
      },
      'delivery',
    );
    expect(issues.applyWebhook).toHaveBeenCalledWith(
      'project',
      'edited',
      expect.objectContaining({ title: 'Remote change' }),
      tx,
      null,
    );
    expect(tx.webhookEvent.create).toHaveBeenCalled();
  });
});
