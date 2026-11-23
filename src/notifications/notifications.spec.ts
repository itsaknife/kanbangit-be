import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Issue, Prisma, NotificationPreference } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { MailService } from '../mail/mail.service.js';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { enqueueNotification, type NotificationEvent } from './notification.delivery.js';
import { channels, deadlineStage, deadlineTerminal } from './notification.rules.js';
import { NotificationsService } from './notifications.service.js';
import { NotificationWorker } from './notification.worker.js';

function database() {
  const events = new Map<string, Record<string, unknown>>();
  const db = {
    repositoryMember: {
      findFirst: vi.fn(async () => ({
        id: 'assignee',
        role: 'OWNER',
        userId: 'owner',
        isActive: true,
      })),
      findMany: vi.fn(async () => [
        { userId: 'owner' },
        { userId: 'assigned' },
        { userId: 'owner' },
      ]),
    },
    notificationPreference: {
      findUnique: vi.fn(async (): Promise<NotificationPreference | null> => null),
    },
    notification: {
      createMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const key = String(data.eventKey);
        if (events.has(key)) return { count: 0 };
        events.set(key, data);
        return { count: 1 };
      }),
      findUniqueOrThrow: vi.fn(async () => ({ id: 'notification' })),
    },
    notificationEmailOutbox: { create: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
    issue: {
      findMany: vi.fn(async () => [{ id: 'issue', repoId: 'project' }]),
      findUnique: vi.fn(),
    },
    $queryRaw: vi.fn(),
  };
  return {
    ...db,
    events,
    $transaction: vi.fn(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db)),
  };
}
const issue = (patch: Partial<Issue> = {}) =>
  ({
    id: 'issue',
    repoId: 'project',
    issueCode: 'TASK-1',
    title: 'Công việc',
    assigneeId: 'assignee',
    status: 'todo',
    endDate: new Date('2026-11-18T00:00:00Z'),
    deletedAt: null,
    updatedAt: new Date('2026-11-18T02:00:00Z'),
    syncVersion: 1,
    ...patch,
  }) as Issue;
const event: NotificationEvent = {
  userId: 'owner',
  actorId: 'actor',
  repositoryId: 'project',
  issueId: 'issue',
  type: 'MENTION',
  eventKey: 'mention:comment:owner',
  title: 'Nhắc đến bạn',
  message: 'Nội dung',
};

describe('M7 notification channel delivery', () => {
  it('defaults both channels on for every group', () => {
    for (const type of ['ASSIGNMENT', 'MENTION', 'STATUS', 'DEADLINE'] as const)
      expect(channels(type, null)).toEqual({ inApp: true, email: true });
  });
  it('excludes the actor before writing or looking up preferences', async () => {
    const db = database();
    await enqueueNotification(db as unknown as Prisma.TransactionClient, {
      ...event,
      actorId: 'owner',
    });
    expect(db.notification.createMany).not.toHaveBeenCalled();
    expect(db.repositoryMember.findFirst).not.toHaveBeenCalled();
  });
  it('does not create events for inactive/unlinked memberships', async () => {
    const db = database();
    db.repositoryMember.findFirst.mockResolvedValue(null!);
    await enqueueNotification(db as unknown as Prisma.TransactionClient, event);
    expect(db.notification.createMany).not.toHaveBeenCalled();
    expect(db.repositoryMember.findFirst).toHaveBeenCalledWith({
      where: { userId: 'owner', repositoryId: 'project', isActive: true },
    });
  });
  it('deduplicates event and email in one transaction', async () => {
    const db = database();
    await enqueueNotification(db as unknown as Prisma.TransactionClient, event);
    await enqueueNotification(db as unknown as Prisma.TransactionClient, event);
    expect(db.events.size).toBe(1);
    expect(db.notificationEmailOutbox.create).toHaveBeenCalledTimes(1);
  });
  it('can disable in-app and email independently', async () => {
    const db = database();
    db.notificationPreference.findUnique.mockResolvedValue({
      mention: false,
      emailMention: true,
    } as NotificationPreference);
    await enqueueNotification(db as unknown as Prisma.TransactionClient, event);
    expect(db.events.get(event.eventKey)?.inApp).toBe(false);
    expect(db.notificationEmailOutbox.create).toHaveBeenCalledTimes(1);
    db.notificationPreference.findUnique.mockResolvedValue({
      mention: true,
      emailMention: false,
    } as NotificationPreference);
    await enqueueNotification(db as unknown as Prisma.TransactionClient, {
      ...event,
      eventKey: 'other',
    });
    expect(db.events.get('other')?.inApp).toBe(true);
    expect(db.notificationEmailOutbox.create).toHaveBeenCalledTimes(1);
  });
});

describe('M7 deadlines and issue change hooks', () => {
  it.each([
    ['2026-11-17T00:59:59Z', null],
    ['2026-11-17T01:00:00Z', 'PREVIOUS_DAY'],
    ['2026-11-18T01:00:00Z', 'DUE'],
    ['2026-11-18T16:59:59Z', 'DUE'],
    ['2026-11-18T17:00:00Z', null],
    ['2026-11-19T01:00:00Z', 'OVERDUE'],
    ['2026-11-28T08:00:00Z', 'OVERDUE'],
    ['2026-11-16T01:00:00Z', null],
  ])('uses Vietnam calendar at %s', (now, stage) => {
    expect(deadlineStage(new Date('2026-11-18'), new Date(now))).toBe(stage);
  });
  it('only terminal statuses cancel reminders; paused remains eligible', () => {
    for (const status of ['done', 'verified', 'closed', 'rejected', 'canceled'] as const)
      expect(deadlineTerminal(status)).toBe(true);
    for (const status of ['todo', 'in_progress', 'reopen', 'paused'] as const)
      expect(deadlineTerminal(status)).toBe(false);
  });
  it('notifies unique owner + new assignee, excluding actor; replay is idempotent', async () => {
    const db = database(),
      service = new NotificationsService(db as unknown as PrismaService);
    const before = issue({ assigneeId: null }),
      after = issue();
    await service.notifyIssueChange(before, after, 'owner');
    await service.notifyIssueChange(before, after, 'owner');
    expect(db.events.size).toBe(1);
    expect([...db.events.values()][0]).toMatchObject({ userId: 'assigned', type: 'ASSIGNMENT' });
    expect(db.notificationEmailOutbox.create).toHaveBeenCalledTimes(1);
    expect(db.repositoryMember.findMany).toHaveBeenCalledWith({
      where: {
        repositoryId: 'project',
        isActive: true,
        userId: { not: null },
        OR: [{ role: 'OWNER' }, { id: 'assignee' }],
      },
    });
  });
  it('notifies owner on unassignment and does nothing on an unchanged edit', async () => {
    const db = database(),
      service = new NotificationsService(db as unknown as PrismaService);
    db.repositoryMember.findMany.mockResolvedValue([{ userId: 'owner' }]);
    await service.notifyIssueChange(issue(), issue({ assigneeId: null }), 'actor');
    expect(db.events.size).toBe(1);
    db.events.clear();
    await service.notifyIssueChange(issue(), issue(), 'actor');
    expect(db.events.size).toBe(0);
  });
  it('cancels pending deadline emails on terminal status or date changes', async () => {
    const db = database(),
      service = new NotificationsService(db as unknown as PrismaService);
    await service.notifyIssueChange(issue(), issue({ status: 'done' }), 'actor');
    expect(db.notificationEmailOutbox.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          notification: { issueId: 'issue', type: 'DEADLINE' },
          status: { in: ['PENDING', 'PROCESSING'] },
        },
      }),
    );
    db.notificationEmailOutbox.updateMany.mockClear();
    await service.notifyIssueChange(issue(), issue({ status: 'paused' }), 'actor');
    expect(db.notificationEmailOutbox.updateMany).not.toHaveBeenCalled();
    await service.notifyIssueChange(issue(), issue({ endDate: null }), 'actor');
    expect(db.notificationEmailOutbox.updateMany).toHaveBeenCalledTimes(1);
  });
  it('sends overdue once per recipient + deadline across later days, including paused', async () => {
    const db = database(),
      service = new NotificationsService(db as unknown as PrismaService);
    db.issue.findUnique.mockResolvedValue(issue({ status: 'paused' }));
    await service.scheduleDeadlines(new Date('2026-11-19T01:00:00Z'));
    await service.scheduleDeadlines(new Date('2026-11-20T01:00:00Z'));
    expect(db.events.size).toBe(2);
    expect(db.notificationEmailOutbox.create).toHaveBeenCalledTimes(2);
    expect([...db.events.keys()].every((key) => key.includes(':OVERDUE:'))).toBe(true);
  });
  it('rechecks deleted/terminal state under project lock before reminders', async () => {
    const db = database(),
      service = new NotificationsService(db as unknown as PrismaService);
    db.issue.findUnique.mockResolvedValue(issue({ deletedAt: new Date() }));
    await service.scheduleDeadlines(new Date('2026-11-18T01:00:00Z'));
    expect(db.events.size).toBe(0);
    db.issue.findUnique.mockResolvedValue(issue({ status: 'closed' }));
    await service.scheduleDeadlines(new Date('2026-11-18T01:00:00Z'));
    expect(db.events.size).toBe(0);
  });
});

describe('M7 durable email delivery', () => {
  let db: ReturnType<typeof database> & {
    notificationEmailOutbox: ReturnType<typeof database>['notificationEmailOutbox'] & {
      findMany: ReturnType<typeof vi.fn>;
      findFirst: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
    };
  };
  const mail = { configured: true, send: vi.fn() };
  let worker: NotificationWorker;
  let notification: Record<string, unknown>;
  beforeEach(() => {
    notification = {
      id: 'unique-notification-id',
      userId: 'owner',
      repositoryId: 'project',
      type: 'STATUS',
      title: 'Tiêu đề',
      message: 'Thông báo',
      issue: issue(),
      user: { identities: [{ email: 'owner@example.test' }] },
    };
    const base = database();
    db = {
      ...base,
      notificationEmailOutbox: {
        ...base.notificationEmailOutbox,
        findMany: vi.fn(async () => [{ id: 'job' }]),
        findFirst: vi.fn(async () => ({ attempts: 1, notification })),
        count: vi.fn(async () => 1),
      },
    };
    mail.configured = true;
    mail.send.mockReset();
    worker = new NotificationWorker(
      db as unknown as PrismaService,
      {} as NotificationsService,
      mail as unknown as MailService,
      {} as ConfigService<Env, true>,
    );
  });
  it('leaves queue untouched without configured mail', async () => {
    mail.configured = false;
    await worker.drain();
    expect(db.notificationEmailOutbox.findMany).not.toHaveBeenCalled();
    await worker.deliver('job');
    expect(db.notificationEmailOutbox.updateMany).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
  });
  it('sends with individual notification id then persists SENT', async () => {
    await worker.deliver('job');
    expect(mail.send).toHaveBeenCalledWith(
      'owner@example.test',
      'Tiêu đề',
      'Thông báo',
      'unique-notification-id',
    );
    expect(db.notificationEmailOutbox.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'SENT' }) }),
    );
  });
  it('does not send if another worker owns the lease', async () => {
    db.notificationEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
    await worker.deliver('job');
    expect(mail.send).not.toHaveBeenCalled();
  });
  it.each(['deleted', 'inactive', 'preferences', 'deadline', 'old-deadline', 'no-address'])(
    'cancels stale delivery: %s',
    async (reason) => {
      if (reason === 'deleted') notification.issue = issue({ deletedAt: new Date() });
      if (reason === 'inactive') db.repositoryMember.findFirst.mockResolvedValue(null!);
      if (reason === 'preferences')
        db.notificationPreference.findUnique.mockResolvedValue({
          emailStatus: false,
        } as NotificationPreference);
      if (reason === 'deadline') {
        notification.type = 'DEADLINE';
        notification.issue = issue({ status: 'closed' });
      }
      if (reason === 'old-deadline') {
        notification.type = 'DEADLINE';
        notification.eventKey = 'deadline:issue:2026-11-17:DUE:owner';
      }
      if (reason === 'no-address') notification.user = { identities: [] };
      await worker.deliver('job');
      expect(mail.send).not.toHaveBeenCalled();
      expect(db.notificationEmailOutbox.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELED' }) }),
      );
    },
  );
  it('retries transient failures without storing provider payloads or secrets', async () => {
    mail.send.mockRejectedValue(new Error('secret provider response'));
    await worker.deliver('job');
    expect(db.notificationEmailOutbox.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'PENDING',
          leaseToken: null,
          nextAttemptAt: expect.any(Date),
        }),
      }),
    );
    expect(JSON.stringify(db.notificationEmailOutbox.updateMany.mock.calls)).not.toContain(
      'secret provider',
    );
  });
  it('stops automatic retries after eight failed attempts', async () => {
    db.notificationEmailOutbox.findFirst.mockImplementation(async () => ({
      attempts: 8,
      notification,
    }));
    mail.send.mockRejectedValue(new Error('offline'));
    await worker.deliver('job');
    expect(db.notificationEmailOutbox.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'FAILED' }) }),
    );
  });
});
