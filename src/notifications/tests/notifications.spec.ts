import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { Issue, Prisma, NotificationPreference, User } from '../../generated/prisma/client.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

import type { MailService } from '../../mail/services/mail.service.js';

import type { ConfigService } from '@nestjs/config';

import type { Env } from '../../config/types/env.types.js';

import { enqueueNotification } from '../utils/notification.delivery.js';
import type { NotificationEvent } from '../types/notification-delivery.types.js';

import { channels, deadlineStage, deadlineTerminal } from '../utils/notification.rules.js';

import { NotificationsService } from '../services/notifications.service.js';

import { NotificationWorker } from '../workers/notification.worker.js';

import { NotificationsController } from '../controllers/notifications.controller.js';
import { notificationEmail } from '../utils/notification-email.js';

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
        { userId: 'assigned' },
        { userId: 'assigned' },
        { userId: 'assigned' },
      ]),
    },
    notificationPreference: {
      findUnique: vi.fn(
        async (): Promise<NotificationPreference | null> =>
          ({
            emailAssignment: true,
            emailMention: true,
            emailStatus: true,
            emailDeadline: true,
          }) as NotificationPreference,
      ),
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
    notificationReceipt: {
      findUnique: vi.fn(async (): Promise<{ eventHash: string } | null> => null),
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
    priority: 'high',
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

describe('M8 notification inbox recipient policy', () => {
  it('uses the same active-project/assignee/broadcast scope for rows and unread count, preserving mentions', async () => {
    const prisma = {
      repositoryMember: { findMany: vi.fn(async () => [{ repositoryId: 'project' }]) },
      notification: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
      issue: { findMany: vi.fn(async () => []) },
    };
    const controller = new NotificationsController(prisma as unknown as PrismaService);
    expect(await controller.list({ id: 'owner-user' } as User)).toEqual({
      data: [],
      unreadCount: 0,
    });
    expect(prisma.repositoryMember.findMany).toHaveBeenCalledWith({
      where: { userId: 'owner-user', isActive: true },
      select: { repositoryId: true },
    });
    const where = {
      userId: 'owner-user',
      inApp: true,
      repositoryId: { in: ['project'] },
      OR: [
        { type: { in: ['MENTION', 'PROJECT_MEMBER'] } },
        {
          issue: {
            is: { deletedAt: null, assignee: { is: { userId: 'owner-user', isActive: true } } },
          },
        },
        {
          type: 'DEADLINE',
          issue: { is: { deletedAt: null, assigneeId: null } },
          OR: [{ eventKey: { contains: ':PREVIOUS_DAY:' } }, { eventKey: { contains: ':DUE:' } }],
        },
      ],
    };
    expect(prisma.notification.findMany).toHaveBeenCalledWith({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    expect(prisma.notification.count).toHaveBeenCalledWith({ where: { ...where, readAt: null } });
  });
});

describe('M7 notification channel delivery', () => {
  it.each(['ASSIGNMENT', 'MENTION', 'STATUS', 'DEADLINE'] as const)(
    'keeps %s in-app without creating email jobs before opt-in',
    async (type) => {
      const db = database();
      db.notificationPreference.findUnique.mockResolvedValue(null);
      await enqueueNotification(db as unknown as Prisma.TransactionClient, { ...event, type });
      expect(db.events.get(event.eventKey)?.inApp).toBe(true);
      expect(db.notificationEmailOutbox.create).not.toHaveBeenCalled();
    },
  );
  it('defaults in-app on and email off for every group', () => {
    for (const type of ['ASSIGNMENT', 'MENTION', 'STATUS', 'DEADLINE'] as const)
      expect(channels(type, null)).toEqual({ inApp: true, email: false });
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
  it('does not recreate expired events or resend email after content has been purged', async () => {
    const db = database();
    db.notificationReceipt.findUnique.mockResolvedValue({ eventHash: 'stored-hash' });
    await enqueueNotification(db as unknown as Prisma.TransactionClient, event);
    expect(db.notification.createMany).not.toHaveBeenCalled();
    expect(db.notificationEmailOutbox.create).not.toHaveBeenCalled();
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
  it('sends status changes only to the assignee even when the actor is the Owner', async () => {
    const db = database(),
      service = new NotificationsService(db as unknown as PrismaService);
    await service.notifyIssueChange(issue(), issue({ status: 'in_progress' }), 'owner');
    expect([...db.events.values()]).toEqual([
      expect.objectContaining({ userId: 'assigned', type: 'STATUS' }),
    ]);
    expect(db.repositoryMember.findMany).toHaveBeenCalledWith({
      where: { repositoryId: 'project', isActive: true, userId: { not: null }, id: 'assignee' },
    });
  });
  it.each(['2026-11-17T01:00:00Z', '2026-11-18T01:00:00Z'])(
    'broadcasts unassigned upcoming/due issues to active linked project members at %s',
    async (now) => {
      const db = database(),
        service = new NotificationsService(db as unknown as PrismaService);
      db.issue.findUnique.mockResolvedValue(issue({ assigneeId: null }));
      db.repositoryMember.findMany.mockResolvedValue([
        { userId: 'owner' },
        { userId: 'member' },
        { userId: 'other' },
        { userId: 'owner' },
      ]);
      await service.scheduleDeadlines(new Date(now));
      expect(db.events.size).toBe(3);
      await service.scheduleDeadlines(new Date(now));
      expect(db.events.size).toBe(3);
      expect(db.notificationEmailOutbox.create).toHaveBeenCalledTimes(3);
      expect(db.repositoryMember.findMany).toHaveBeenCalledWith({
        where: { repositoryId: 'project', isActive: true, userId: { not: null } },
      });
    },
  );
  it('does not broadcast unassigned overdue or status/assignment changes', async () => {
    const db = database(),
      service = new NotificationsService(db as unknown as PrismaService);
    db.issue.findUnique.mockResolvedValue(issue({ assigneeId: null }));
    await service.scheduleDeadlines(new Date('2026-11-19T01:00:00Z'));
    await service.notifyIssueChange(
      issue(),
      issue({ assigneeId: null, status: 'in_progress' }),
      'actor',
    );
    expect(db.events.size).toBe(0);
    expect(db.repositoryMember.findMany).not.toHaveBeenCalled();
  });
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
  it('notifies only the unique new assignee, excluding actor; replay is idempotent', async () => {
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
        id: 'assignee',
      },
    });
  });
  it('does not notify anyone on unassignment or unchanged edit', async () => {
    const db = database(),
      service = new NotificationsService(db as unknown as PrismaService);
    db.repositoryMember.findMany.mockResolvedValue([{ userId: 'owner' }]);
    await service.notifyIssueChange(issue(), issue({ assigneeId: null }), 'actor');
    expect(db.events.size).toBe(0);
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
    expect(db.events.size).toBe(1);
    expect(db.notificationEmailOutbox.create).toHaveBeenCalledTimes(1);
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
      repository: {
        id: 'project',
        displayName: 'Project thử nghiệm',
        fullName: 'owner/repo',
      },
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
      { get: () => 'http://localhost:3000' } as unknown as ConfigService<Env, true>,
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
      expect.stringContaining('http://localhost:3000/projects/project/issues/issue'),
      'unique-notification-id',
      expect.stringContaining('Mở Issue'),
    );
    expect(mail.send.mock.calls[0][4]).toContain('Project thử nghiệm');
    expect(mail.send.mock.calls[0][4]).toContain('TASK-1');
    expect(mail.send.mock.calls[0][4]).toContain('Công việc');
    expect(mail.send.mock.calls[0][4]).toContain('Ưu tiên');
    expect(db.notificationEmailOutbox.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'SENT' }) }),
    );
  });

  describe('notification email presentation', () => {
    it('creates a project-branded HTML email with issue details and a direct issue link', () => {
      const email = notificationEmail(
        {
          type: 'MENTION',
          title: 'TASK-1: Bạn được nhắc đến',
          message: 'An & B đã nhắc bạn trong bình luận.',
        },
        { id: 'project id', displayName: 'Kế hoạch <Q4>', fullName: 'org/repo' },
        {
          id: 'issue/id',
          issueCode: 'TASK-1',
          title: 'Review <script>alert(1)</script>',
          status: 'in_progress',
          priority: 'high',
          endDate: new Date('2026-12-20T00:00:00.000Z'),
        },
        'https://app.example.test',
      );

      expect(email.html).toContain('Kế hoạch &lt;Q4&gt;');
      expect(email.html).toContain('Review &lt;script&gt;alert(1)&lt;/script&gt;');
      expect(email.html).not.toContain('<script>');
      expect(email.html).toContain(
        'https://app.example.test/projects/project%20id/issues/issue%2Fid',
      );
      expect(email.html).toContain('Trạng thái<br>');
      expect(email.html).toContain('>Đang thực hiện</strong>');
      expect(email.html).toContain('Ưu tiên<br>');
      expect(email.html).toContain('>Cao</strong>');
      expect(email.text).toContain(
        'https://app.example.test/projects/project%20id/issues/issue%2Fid',
      );
    });

    it('links project-level notifications to the project issue list', () => {
      const email = notificationEmail(
        { type: 'MENTION', title: 'Thông báo', message: 'Chi tiết' },
        { id: 'project', displayName: null, fullName: 'owner/repo' },
        null,
        'https://app.example.test',
      );

      expect(email.html).toContain('owner/repo');
      expect(email.html).toContain('https://app.example.test/projects/project/issues');
      expect(email.html).toContain('Mở Project');
    });
  });
  it('cancels an old Owner-only job when the Owner is not the assignee', async () => {
    notification.issue = issue({ assigneeId: 'someone-else' });
    await worker.deliver('job');
    expect(mail.send).not.toHaveBeenCalled();
  });
  it('does not send pending email when preferences have never been opted in', async () => {
    db.notificationPreference.findUnique.mockResolvedValue(null);
    await worker.deliver('job');
    expect(mail.send).not.toHaveBeenCalled();
  });
  it('keeps direct mentions eligible even when the recipient is not assigned', async () => {
    notification.type = 'MENTION';
    notification.issue = issue({ assigneeId: 'someone-else' });
    await worker.deliver('job');
    expect(mail.send).toHaveBeenCalledTimes(1);
  });
  it.each(['PREVIOUS_DAY', 'DUE', 'OVERDUE'])(
    'rechecks eligibility for unassigned deadline email stage %s',
    async (stage) => {
      notification.type = 'DEADLINE';
      notification.issue = issue({ assigneeId: null });
      notification.eventKey = `deadline:issue:2026-11-18:${stage}:owner`;
      await worker.deliver('job');
      expect(mail.send).toHaveBeenCalledTimes(stage === 'OVERDUE' ? 0 : 1);
    },
  );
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
