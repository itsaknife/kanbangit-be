import { describe, expect, it, vi } from 'vitest';

import type { AccessService } from '../../access/services/access.service.js';

import type { EmbeddingService } from '../../ai/services/embedding.service.js';

import type { Issue, User } from '../../generated/prisma/client.js';

import type { GithubService } from '../../github/services/github.service.js';

import type { GithubIssue } from '../../github/types/github.types.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

import type { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

import { IssuesService } from '../services/issues.service.js';

function fixture() {
  const row = (id: string, overrides: Partial<Issue> = {}) =>
    ({
      id,
      repoId: 'project',
      issueCode: id,
      title: id,
      number: null,
      githubId: null,
      body: null,
      labels: [],
      assignees: [],
      status: 'todo',
      state: 'open',
      parentId: null,
      estimateMinutes: 30,
      deletedAt: null,
      syncStatus: 'SYNCED',
      ...overrides,
    }) as Issue;
  const visible = row('visible');
  const hidden = row('10000000-0000-4000-8000-000000000061', {
    parentId: visible.id,
    deletedAt: new Date(),
    estimateMinutes: 900,
  });
  const rows = [visible, hidden, row('foreign', { repoId: 'other' })];
  const matches = (candidate: Issue, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => candidate[key as keyof Issue] === value);
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: 'project' }]),
    repositoryMember: {
      findUnique: vi.fn(async () => ({ id: 'member', isActive: true, userId: 'user' })),
    },
    issue: {
      findFirst: vi.fn(async ({ where }) => rows.find((r) => matches(r, where)) ?? null),
      findUnique: vi.fn(
        async ({ where }) => rows.find((r) => matches(r, where.repoId_number)) ?? null,
      ),
      findMany: vi.fn(async ({ where }) => rows.filter((r) => matches(r, where))),
      count: vi.fn(async ({ where }) => rows.filter((r) => matches(r, where)).length),
      update: vi.fn(),
      create: vi.fn(),
    },
  };
  const prisma = { ...tx, $transaction: vi.fn(async (fn: (db: typeof tx) => unknown) => fn(tx)) };
  const access = { requireMember: vi.fn(), requireConnectedOwner: vi.fn() };
  const realtime = { emitIssueUpdated: vi.fn(), emitIssueCreated: vi.fn() };
  const gh: GithubIssue = {
    id: 61,
    number: 61,
    title: 'Remote',
    body: `<!-- kanbangit-sync:${hidden.id} -->`,
    state: 'open',
    labels: [],
    assignees: [],
    user: { login: 'owner', avatar_url: '' },
    html_url: 'https://github.com/owner/repo/issues/61',
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-02T00:00:00Z',
    closed_at: null,
  };
  const github = { listIssues: vi.fn(async () => [gh]) };
  const service = new IssuesService(
    prisma as unknown as PrismaService,
    github as unknown as GithubService,
    access as unknown as AccessService,
    realtime as unknown as RealtimeGateway,
    { queueRepo: vi.fn() } as unknown as EmbeddingService,
  );
  return { service, visible, hidden, rows, tx, realtime, gh, user: { id: 'user' } as User };
}

describe('deleted issue visibility', () => {
  it('excludes hidden and foreign rows from lists/counts and descendant estimates', async () => {
    const f = fixture();
    const result = await f.service.list(f.user, 'project', { page: 1, limit: 20 });
    expect(result).toMatchObject({
      data: [{ id: 'visible', subIssueEstimateMinutes: 0, combinedEstimateMinutes: 30 }],
      pagination: { total: 1 },
    });
    expect((result as { data: unknown[] }).data).toHaveLength(1);
    await expect(f.service.get(f.user, 'project', 'visible')).resolves.toMatchObject({
      combinedEstimateMinutes: 30,
    });
  });
  it('denies detail, updates and sub-issue access to hidden rows', async () => {
    const f = fixture();
    await expect(f.service.get(f.user, 'project', f.hidden.id)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      f.service.update(f.user, 'project', f.hidden.id, { title: 'Edited' }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(f.service.subIssues(f.user, 'project', f.hidden.id)).rejects.toMatchObject({
      status: 404,
    });
    expect(f.tx.issue.update).not.toHaveBeenCalled();
  });
  it('rejects assigning a hidden parent before changing the hierarchy', async () => {
    const f = fixture();
    await expect(
      f.service.setParent(f.user, 'project', 'visible', f.hidden.id),
    ).rejects.toMatchObject({ response: { code: 'INVALID_PARENT_ISSUE' } });
    expect(f.tx.issue.update).not.toHaveBeenCalled();
  });
  it('does not import an unbound tombstone again through its sync marker', async () => {
    const f = fixture();
    await f.service.backfill(f.user, {
      id: 'project',
      providerType: 'GITHUB',
      owner: 'owner',
      name: 'repo',
    });
    expect(f.tx.issue.create).not.toHaveBeenCalled();
    expect(f.tx.issue.update).not.toHaveBeenCalled();
    expect(f.realtime.emitIssueCreated).not.toHaveBeenCalled();
  });
  it('does not update a bound tombstone on import or webhook', async () => {
    const f = fixture();
    f.hidden.number = 61;
    f.hidden.githubId = 61n;
    await f.service.backfill(f.user, {
      id: 'project',
      providerType: 'GITHUB',
      owner: 'owner',
      name: 'repo',
    });
    await f.service.applyWebhook('project', 'edited', f.gh);
    expect(f.tx.issue.create).not.toHaveBeenCalled();
    expect(f.tx.issue.update).not.toHaveBeenCalled();
  });
  it('rechecks visibility under the lock before publishing a previously visible snapshot', async () => {
    const f = fixture();
    const snapshot = { ...f.visible };
    f.visible.deletedAt = new Date();
    await f.service.publishGithub({ row: snapshot, created: false });
    expect(f.tx.$queryRaw).toHaveBeenCalled();
    expect(f.realtime.emitIssueUpdated).not.toHaveBeenCalled();
  });
});
