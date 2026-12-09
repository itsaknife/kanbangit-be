import { describe, it, expect, vi } from 'vitest';

import { ConfigService } from '@nestjs/config';

import { CommentsService } from '../services/comments.service.js';

import type { CollaborationAccess } from '../../collaboration/services/collaboration-access.service.js';

import type { Prisma, RepositoryMember, User } from '../../generated/prisma/client.js';

describe('mention integration with M7 channels', () => {
  it('keeps the delivered-recipient ledger across edit/remove/re-add and respects email preference', async () => {
    const actor = '10000000-0000-4000-8000-000000000001';
    const recipient = '10000000-0000-4000-8000-000000000002';
    const ledger = new Set<string>();
    const row = {
      id: 'comment',
      issueId: 'issue',
      authorId: 'member',
      content: 'content',
      author: { id: 'member', login: 'actor', user: null },
      attachments: [],
    };
    const tx = {
      issue: { findUniqueOrThrow: vi.fn(async () => ({ issueCode: 'TASK-1', title: 'Issue' })) },
      comment: {
        create: vi.fn(async () => row),
        update: vi.fn(async () => row),
        findFirst: vi.fn(async () => row),
        findUniqueOrThrow: vi.fn(async () => row),
      },
      repositoryMember: {
        findMany: vi.fn(async () => [{ userId: actor }, { userId: recipient }]),
        findFirst: vi.fn(async () => ({ userId: recipient, isActive: true })),
      },
      commentMention: {
        findUnique: vi.fn(async ({ where }: { where: { commentId_userId: { userId: string } } }) =>
          ledger.has(where.commentId_userId.userId) ? {} : null,
        ),
        create: vi.fn(async ({ data }: { data: { userId: string } }) => {
          ledger.add(data.userId);
        }),
      },
      notificationPreference: {
        findUnique: vi.fn(async () => ({ mention: true, emailMention: false })),
      },
      notification: { createMany: vi.fn(async () => ({ count: 1 })) },
      notificationReceipt: { findUnique: vi.fn(async () => null) },
      notificationEmailOutbox: { create: vi.fn() },
    };
    const access = {
      transaction: vi.fn(
        async (
          _user: User,
          _project: string,
          action: (client: Prisma.TransactionClient, viewer: RepositoryMember) => unknown,
        ) =>
          action(tx as unknown as Prisma.TransactionClient, { id: 'member' } as RepositoryMember),
      ),
      issue: vi.fn(),
      canManage: vi.fn(() => true),
    } as unknown as CollaborationAccess;
    const service = new CommentsService(access, new ConfigService({ NODE_ENV: 'test' }));
    const user = { id: actor, login: 'actor' } as User;
    const content = `[@self](mention:${actor}) [@other](mention:${recipient}) [@duplicate](mention:${recipient})`;
    await service.create(user, 'project', 'issue', content);
    await service.update(user, 'project', 'comment', 'removed');
    await service.update(user, 'project', 'comment', content);
    expect(ledger).toEqual(new Set([recipient]));
    expect(tx.notification.createMany).toHaveBeenCalledTimes(1);
    expect(tx.notificationEmailOutbox.create).not.toHaveBeenCalled();
    expect(tx.notification.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: recipient, inApp: true, type: 'MENTION' }),
      }),
    );
  });
});
