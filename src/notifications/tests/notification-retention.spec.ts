import { ConfigService } from '@nestjs/config';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../config/types/env.types.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

import { NotificationRetentionWorker } from '../workers/notification-retention.worker.js';

import { notificationEventHash, retentionCutoff } from '../utils/notification-retention.rules.js';

const now = new Date('2026-11-24T06:00:00Z');

function fixture() {
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: 'project' }]),
    notificationPreference: {
      findUnique: vi.fn(async (): Promise<{ retentionDays: number | null } | null> => ({
        retentionDays: 7,
      })),
    },
    notification: {
      findMany: vi
        .fn()
        .mockResolvedValueOnce([{ id: 'old' }, { id: 'claimed' }])
        .mockResolvedValueOnce([{ id: 'old', eventKey: 'deadline:issue:date:OVERDUE:user' }]),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    notificationEmailOutbox: { updateMany: vi.fn(async () => ({ count: 1 })) },
    notificationReceipt: { createMany: vi.fn(async () => ({ count: 1 })) },
  };
  const prisma = {
    notificationPreference: {
      findMany: vi.fn(async (): Promise<{ id: string; userId: string; repositoryId: string }[]> => [
        { id: 'policy', userId: 'user', repositoryId: 'project' },
      ]),
    },
    $transaction: vi.fn(async (action: (db: typeof tx) => unknown) => action(tx)),
  };
  const config = new ConfigService({ NOTIFICATION_WORKER_ENABLED: true }) as ConfigService<
    Env,
    true
  >;
  return {
    tx,
    prisma,
    worker: new NotificationRetentionWorker(prisma as unknown as PrismaService, config),
  };
}

afterEach(() => vi.useRealTimers());

describe('notification retention', () => {
  it('uses elapsed 24-hour days and stable compact event hashes', () => {
    expect(retentionCutoff(now, 7)).toEqual(new Date('2026-11-17T06:00:00Z'));
    expect(notificationEventHash('event:user')).toMatch(/^[a-f0-9]{64}$/);
    expect(notificationEventHash('event:user')).toBe(notificationEventHash('event:user'));
    expect(notificationEventHash('event:user')).not.toBe(notificationEventHash('event:other'));
  });
  it.each([null, undefined, 28])(
    're-reads the policy under the project lock and skips disabled/removed/invalid retention %s',
    async (days) => {
      const { tx, worker } = fixture();
      tx.notificationPreference.findUnique.mockResolvedValue(
        days === undefined ? null : { retentionDays: days },
      );
      expect(await worker.cleanup('user', 'project', now)).toBe(0);
      expect(tx.$queryRaw).toHaveBeenCalled();
      expect(tx.notificationPreference.findUnique).toHaveBeenCalledWith({
        where: { userId_repositoryId: { userId: 'user', repositoryId: 'project' } },
      });
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.notificationPreference.findUnique.mock.invocationCallOrder[0],
      );
      expect(tx.notification.findMany).not.toHaveBeenCalled();
    },
  );
  it('does nothing for a removed project', async () => {
    const { tx, worker } = fixture();
    tx.$queryRaw.mockResolvedValue([]);
    expect(await worker.cleanup('user', 'project', now)).toBe(0);
    expect(tx.notificationPreference.findUnique).not.toHaveBeenCalled();
  });
  it('purges content only within the user/project/age scope, preserves receipts before deletion, and defers claimed email', async () => {
    const { tx, worker } = fixture();
    expect(await worker.cleanup('user', 'project', now)).toBe(1);
    const scope = {
      userId: 'user',
      repositoryId: 'project',
      createdAt: { lt: retentionCutoff(now, 7) },
    };
    expect(tx.notification.findMany).toHaveBeenNthCalledWith(1, {
      where: { ...scope, NOT: { emailOutbox: { is: { status: 'PROCESSING' } } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 250,
      select: { id: true },
    });
    expect(tx.notificationEmailOutbox.updateMany).toHaveBeenCalledWith({
      where: { notificationId: { in: ['old', 'claimed'] }, status: 'PENDING' },
      data: { status: 'CANCELED', leaseToken: null, leaseUntil: null },
    });
    expect(tx.notificationReceipt.createMany).toHaveBeenCalledWith({
      data: [
        {
          userId: 'user',
          repositoryId: 'project',
          eventHash: notificationEventHash('deadline:issue:date:OVERDUE:user'),
        },
      ],
      skipDuplicates: true,
    });
    expect(tx.notification.deleteMany).toHaveBeenCalledWith({
      where: {
        ...scope,
        id: { in: ['old'] },
        OR: [
          { emailOutbox: { is: null } },
          { emailOutbox: { is: { status: { in: ['SENT', 'CANCELED', 'FAILED'] } } } },
        ],
      },
    });
    expect(tx.notificationReceipt.createMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.notification.deleteMany.mock.invocationCallOrder[0],
    );
  });
  it('never deletes content if the deduplication ledger fails', async () => {
    const { tx, worker } = fixture();
    tx.notificationReceipt.createMany.mockRejectedValueOnce(new Error('database error'));
    await expect(worker.cleanup('user', 'project', now)).rejects.toThrow('database error');
    expect(tx.notification.deleteMany).not.toHaveBeenCalled();
  });
  it('defers every row if email delivery claimed the entire batch', async () => {
    const { tx, worker } = fixture();
    tx.notification.findMany
      .mockReset()
      .mockResolvedValueOnce([{ id: 'claimed' }])
      .mockResolvedValueOnce([]);
    expect(await worker.cleanup('user', 'project', now)).toBe(0);
    expect(tx.notification.deleteMany).not.toHaveBeenCalled();
    expect(tx.notificationReceipt.createMany).not.toHaveBeenCalled();
  });
  it('can purge legacy notifications without event keys and does not invent receipts', async () => {
    const { tx, worker } = fixture();
    tx.notification.findMany
      .mockReset()
      .mockResolvedValueOnce([{ id: 'old' }])
      .mockResolvedValueOnce([{ id: 'old', eventKey: null }]);
    expect(await worker.cleanup('user', 'project', now)).toBe(1);
    expect(tx.notificationReceipt.createMany).not.toHaveBeenCalled();
  });
  it('visits bounded policy batches without starving policies beyond the first page', async () => {
    const { prisma, worker } = fixture();
    const cleanup = vi.spyOn(worker, 'cleanup').mockResolvedValue(0);
    prisma.notificationPreference.findMany
      .mockResolvedValueOnce(
        Array.from({ length: 50 }, (_, i) => ({
          id: `policy-${i}`,
          userId: 'user',
          repositoryId: 'project',
        })),
      )
      .mockResolvedValueOnce([]);
    await worker.sweep(now);
    await worker.sweep(now);
    expect(cleanup).toHaveBeenCalledTimes(50);
    expect(prisma.notificationPreference.findMany).toHaveBeenNthCalledWith(2, {
      where: { retentionDays: { not: null }, id: { gt: 'policy-49' } },
      select: { id: true, userId: true, repositoryId: true },
      orderBy: { id: 'asc' },
      take: 50,
    });
    await worker.sweep(now);
    expect(prisma.notificationPreference.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { retentionDays: { not: null } } }),
    );
  });
  it('runs cleanup independently of mail transport and honors worker disabling/shutdown', async () => {
    vi.useFakeTimers();
    const { worker, prisma } = fixture();
    const sweep = vi.spyOn(worker, 'sweep').mockResolvedValue();
    worker.onModuleInit();
    await vi.advanceTimersByTimeAsync(5 * 60000);
    expect(sweep).toHaveBeenCalledTimes(2);
    await worker.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(5 * 60000);
    expect(sweep).toHaveBeenCalledTimes(2);
    const disabled = new NotificationRetentionWorker(
      prisma as unknown as PrismaService,
      new ConfigService({ NOTIFICATION_WORKER_ENABLED: false }) as ConfigService<Env, true>,
    );
    const disabledSweep = vi.spyOn(disabled, 'sweep');
    disabled.onModuleInit();
    expect(disabledSweep).not.toHaveBeenCalled();
    await disabled.onModuleDestroy();
  });
});
