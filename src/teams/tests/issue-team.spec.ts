import 'reflect-metadata';

import { plainToInstance } from 'class-transformer';

import { validate } from 'class-validator';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessService } from '../../access/services/access.service.js';

import type { EmbeddingService } from '../../ai/services/embedding.service.js';

import type { Issue, Prisma, User } from '../../generated/prisma/client.js';

import type { GithubService } from '../../github/services/github.service.js';

import { CreateIssueDto } from '../../issues/dto/create-issue.dto.js';

import { UpdateIssueDto } from '../../issues/dto/update-issue.dto.js';

import { IssueListQuery } from '../../issues/dto/issue-list.dto.js';

import { toIssueDto } from '../../issues/utils/issue.mapper.js';

import { IssuesService } from '../../issues/services/issues.service.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

import type { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

const projectId = '10000000-0000-4000-8000-000000000100';

const teamId = '10000000-0000-4000-8000-000000000200';

const trackerId = '10000000-0000-4000-8000-000000000300';

const issueId = '10000000-0000-4000-8000-000000000400';

const user: User = {
  id: 'user',
  legacyId: null,
  githubId: null,
  login: 'member',
  name: null,
  avatarUrl: '',
  displayName: null,
  customAvatarUrl: null,
  accessToken: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const issue: Issue = {
  priority: 'normal',
  progress: 0,
  id: issueId,
  legacyId: null,
  githubId: null,
  repoId: projectId,
  number: null,
  issueCode: 'TASK-001',
  trackerId,
  title: 'Task',
  body: null,
  state: 'open',
  status: 'todo',
  labels: [],
  assignees: [],
  authorLogin: null,
  authorAvatar: null,
  htmlUrl: null,
  githubUpdatedAt: null,
  githubCreatedAt: null,
  closedAt: null,
  deletedAt: null,
  dueDate: null,
  startDate: null,
  endDate: null,
  estimateMinutes: null,
  assigneeId: null,
  teamId,
  parentId: null,
  syncStatus: 'SYNCED',
  syncVersion: 0,
  lastSyncedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe('M7 issue Team assignment', () => {
  const db = {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    repositoryMember: { findUnique: vi.fn() },
    team: { findFirst: vi.fn() },
    tracker: { findFirst: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
    issue: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    issueStatusHistory: { create: vi.fn() },
    repository: { findUniqueOrThrow: vi.fn() },
    syncJob: { create: vi.fn(), findFirst: vi.fn() },
  };
  const access = { requireMember: vi.fn() };
  const realtime = { emitIssueCreated: vi.fn(), emitIssueUpdated: vi.fn() };
  const service = new IssuesService(
    db as unknown as PrismaService,
    {} as GithubService,
    access as unknown as AccessService,
    realtime as unknown as RealtimeGateway,
    { queueRepo: vi.fn() } as unknown as EmbeddingService,
  );

  beforeEach(() => {
    vi.resetAllMocks();
    db.$transaction.mockImplementation((fn: (tx: Prisma.TransactionClient) => unknown) =>
      fn(db as unknown as Prisma.TransactionClient),
    );
    db.repositoryMember.findUnique.mockResolvedValue({
      id: 'membership',
      userId: user.id,
      role: 'MEMBER',
      isActive: true,
    });
    db.team.findFirst.mockResolvedValue({ id: teamId, repositoryId: projectId });
    db.issue.findUnique.mockResolvedValue(issue);
    db.issue.findFirst.mockResolvedValue(issue);
    db.issue.findMany.mockResolvedValue([]);
    db.issue.create.mockResolvedValue(issue);
    db.issue.update.mockImplementation(async ({ data }: { data: Partial<Issue> }) => ({
      ...issue,
      ...data,
    }));
    db.tracker.findFirst.mockResolvedValue({ id: trackerId });
    db.tracker.updateMany.mockResolvedValue({ count: 1 });
    db.tracker.findUniqueOrThrow.mockResolvedValue({
      id: trackerId,
      prefix: 'TASK',
      nextSequence: 2,
    });
    db.repository.findUniqueOrThrow.mockResolvedValue({ providerType: 'KANBANGIT' });
  });

  it('creates Normal by default and preserves an explicitly chosen priority', async () => {
    await service.create(user, projectId, { title: 'Task', trackerId });
    expect(db.issue.create.mock.calls[0][0].data.priority).toBe('normal');
    await service.create(user, projectId, { title: 'Task', trackerId, priority: 'immediate' });
    expect(db.issue.create.mock.calls[1][0].data.priority).toBe('immediate');
  });

  it('lets active Members edit priority without enqueueing a GitHub-compatible change', async () => {
    await service.update(user, projectId, issueId, { priority: 'urgent' });
    expect(db.issue.update.mock.calls[0][0].data.priority).toBe('urgent');
    expect(db.issue.update.mock.calls[0][0].data.syncStatus).toBeUndefined();
    expect(db.syncJob.create).not.toHaveBeenCalled();
    expect(db.issueStatusHistory.create).not.toHaveBeenCalled();
    expect(toIssueDto({ ...issue, priority: 'urgent' }).priority).toBe('urgent');
  });

  it('does not allow a revoked membership to change priority', async () => {
    db.repositoryMember.findUnique.mockResolvedValue({ userId: user.id, isActive: false });
    await expect(service.update(user, projectId, issueId, { priority: 'high' })).rejects.toThrow(
      'Membership',
    );
    expect(db.issue.update).not.toHaveBeenCalled();
  });

  it('validates nullable Team UUIDs in both create and update and preserves them through whitelisting', async () => {
    for (const Dto of [CreateIssueDto, UpdateIssueDto]) {
      for (const value of [teamId, null, undefined]) {
        const dto = plainToInstance(Dto, { title: 'Task', trackerId, teamId: value });
        expect(await validate(dto, { whitelist: true })).toEqual([]);
        expect(dto.teamId).toBe(value);
      }
      expect(
        await validate(plainToInstance(Dto, { title: 'Task', trackerId, teamId: 'bad' })),
      ).not.toEqual([]);
    }
    expect(await validate(plainToInstance(IssueListQuery, { teamId: 'bad' }))).not.toEqual([]);
  });

  it('allows an active project Member to assign a same-project Team on creation', async () => {
    await service.create(user, projectId, { title: 'Task', trackerId, teamId });
    expect(db.team.findFirst).toHaveBeenCalledWith({
      where: { id: teamId, repositoryId: projectId },
    });
    expect(db.issue.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ teamId }) }),
    );
  });

  it('rejects a foreign or missing Team before creating or editing an issue', async () => {
    db.team.findFirst.mockResolvedValue(null);
    await expect(
      service.create(user, projectId, { title: 'Task', trackerId, teamId }),
    ).rejects.toThrow('Team phải thuộc cùng Project');
    await expect(service.update(user, projectId, issueId, { teamId })).rejects.toThrow(
      'Team phải thuộc cùng Project',
    );
    expect(db.issue.create).not.toHaveBeenCalled();
    expect(db.issue.update).not.toHaveBeenCalled();
  });

  it('writes a Team change without adding GitHub sync work', async () => {
    await service.update(user, projectId, issueId, { teamId });
    expect(db.issue.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ teamId }) }),
    );
    expect(db.syncJob.create).not.toHaveBeenCalled();
    expect(realtime.emitIssueUpdated).toHaveBeenCalledWith(
      projectId,
      expect.objectContaining({ teamId }),
    );
  });

  it('supports clearing the Team and preserves it when omitted', async () => {
    await service.update(user, projectId, issueId, { teamId: null });
    expect(db.issue.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ teamId: null }) }),
    );
    await service.update(user, projectId, issueId, {});
    const data = db.issue.update.mock.calls.at(-1)?.[0].data;
    expect(data).not.toHaveProperty('teamId');
    expect(db.team.findFirst).not.toHaveBeenCalled();
  });

  it('scopes Team filters to the current project', async () => {
    await service.list(user, projectId, { teamId });
    expect(db.issue.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ repoId: projectId, teamId }) }),
    );
  });

  it('returns Team ID or null in the issue API', () => {
    expect(toIssueDto(issue).teamId).toBe(teamId);
    expect(toIssueDto({ ...issue, teamId: null }).teamId).toBeNull();
  });
});
