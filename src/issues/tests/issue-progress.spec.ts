import { describe, expect, it, vi } from 'vitest';

import type { Issue, User } from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import type { AccessService } from '../../access/services/access.service.js';
import type { GithubService } from '../../github/services/github.service.js';
import type { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';
import type { EmbeddingService } from '../../ai/services/embedding.service.js';
import { IssuesService } from '../services/issues.service.js';

function fixture() {
  let issue = {
    id: 'issue',
    repoId: 'project',
    trackerId: 'tracker',
    issueCode: 'TASK-001',
    number: null,
    legacyId: null,
    githubId: null,
    title: 'Task',
    body: null,
    labels: [],
    assignees: [],
    authorLogin: null,
    authorAvatar: null,
    htmlUrl: null,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    githubCreatedAt: null,
    githubUpdatedAt: null,
    closedAt: null,
    dueDate: null,
    startDate: null,
    endDate: null,
    estimateMinutes: null,
    parentId: null,
    teamId: null,
    assigneeId: null,
    status: 'todo',
    state: 'open',
    priority: 'normal',
    progress: 0,
    deletedAt: null,
    syncVersion: 0,
    lastSyncedAt: null,
    syncStatus: 'SYNCED',
  } as Issue;

  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'project' }]),
    repositoryMember: {
      findUnique: vi.fn().mockResolvedValue({
        id: 'member',
        userId: 'user',
        role: 'MEMBER',
        isActive: true,
      }),
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        id: 'member',
        userId: 'user',
        role: 'MEMBER',
        isActive: true,
      }),
    },
    issue: {
      findFirst: vi.fn(async () => issue),
      findMany: vi.fn(async () => [issue]),
      update: vi.fn(async ({ data }: { data: Partial<Issue> }) => {
        issue = { ...issue, ...data };
        return issue;
      }),
    },
    issueStatusHistory: { create: vi.fn() },
    repository: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({ providerType: 'KANBANGIT' }),
    },
  };
  const prisma = {
    ...tx,
    $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  } as unknown as PrismaService;
  const access = { requireMember: vi.fn() };
  const realtime = { emitIssueUpdated: vi.fn(), emitIssueCreated: vi.fn() };
  const embeddings = { queueRepo: vi.fn() };
  const service = new IssuesService(
    prisma,
    {} as GithubService,
    access as unknown as AccessService,
    realtime as unknown as RealtimeGateway,
    embeddings as unknown as EmbeddingService,
  );

  return { service, tx, issue };
}

describe('Issue progress updates', () => {
  it('allows a member to save other fields when the submitted progress is unchanged at zero', async () => {
    const f = fixture();

    await expect(
      f.service.update({ id: 'user' } as User, 'project', 'issue', {
        endDate: '2026-12-10',
        progress: 0,
      }),
    ).resolves.toMatchObject({ progress: 0, endDate: '2026-12-10' });

    expect(f.tx.repositoryMember.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it('allows the assignee to decrease progress from one to zero', async () => {
    const f = fixture();
    f.issue.assigneeId = 'member';
    f.issue.progress = 1;

    await expect(
      f.service.update({ id: 'user' } as User, 'project', 'issue', { progress: 0 }),
    ).resolves.toMatchObject({ progress: 0 });

    expect(f.tx.issue.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ progress: 0 }) }),
    );
  });

  it.each(['done', 'verified', 'closed'] as const)(
    'preserves manually set progress when status changes to %s',
    async (status) => {
      const f = fixture();
      f.issue.progress = 37;

      await expect(
        f.service.updateStatus({ id: 'user' } as User, 'project', 'issue', status),
      ).resolves.toMatchObject({ status, progress: 37 });
    },
  );

  it('still restricts members from changing progress on issues assigned to someone else', async () => {
    const f = fixture();
    f.issue.assigneeId = 'another-member';

    await expect(
      f.service.update({ id: 'user' } as User, 'project', 'issue', { progress: 1 }),
    ).rejects.toMatchObject({ status: 403 });

    expect(f.tx.issue.update).not.toHaveBeenCalled();
  });
});
