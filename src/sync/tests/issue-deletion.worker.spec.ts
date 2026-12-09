import { ConfigService } from '@nestjs/config';

import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../../config/types/env.types.js';

import type { GithubService } from '../../github/services/github.service.js';

import type { GithubIssue } from '../../github/types/github.types.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

import type { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

import { toIssueFields } from '../../issues/utils/issue.mapper.js';

import { SyncWorker } from '../workers/sync.worker.js';

function fixture() {
  const gh: GithubIssue = {
    id: 123,
    number: 1,
    title: 'Issue',
    body: '',
    state: 'open',
    labels: [],
    assignees: [],
    user: { login: 'owner', avatar_url: '' },
    html_url: 'https://github.com/owner/repo/issues/1',
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-02T00:00:00Z',
    closed_at: null,
  };
  const issue = {
    ...toIssueFields(gh),
    id: 'issue',
    repoId: 'project',
    deletedAt: null as Date | null,
    parentId: null,
    syncVersion: 0,
    syncStatus: 'PENDING_SYNC',
  };
  const job = {
    id: 'job',
    repositoryId: 'project',
    issueId: 'issue',
    status: 'PENDING',
    nextRetryAt: null,
    retryCount: 0,
  };
  const tx = {
    $queryRaw: vi.fn(async () => []),
    repository: {
      findUniqueOrThrow: vi.fn(async () => ({
        providerType: 'GITHUB',
        githubSyncEnabled: true,
        owner: 'owner',
        name: 'repo',
        connectedById: 'owner',
      })),
    },
    repositoryMember: { findFirst: vi.fn(async () => ({ user: { id: 'owner' } })) },
    syncJob: {
      findUnique: vi.fn(async () => job),
      findUniqueOrThrow: vi.fn(async () => job),
      update: vi.fn(async ({ data }) => Object.assign(job, data)),
    },
    issue: {
      findUniqueOrThrow: vi.fn(async () => ({ ...issue })),
      findFirst: vi.fn(async () => (issue.deletedAt ? null : issue)),
      findMany: vi.fn(async () => []),
      update: vi.fn(async ({ data }) => Object.assign(issue, data)),
    },
  };
  const db = { ...tx, $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)) };
  const realtime = { emitIssueUpdated: vi.fn() };
  const github = {
    requireWrite: vi.fn(),
    updateIssue: vi.fn(async () => gh),
    setParent: vi.fn(),
    createIssue: vi.fn(),
  };
  const worker = new SyncWorker(
    db as unknown as PrismaService,
    github as unknown as GithubService,
    realtime as unknown as RealtimeGateway,
    new ConfigService({
      DATABASE_URL: 'postgresql://unused:unused@localhost/unused',
      DATABASE_SSL: false,
    }) as ConfigService<Env, true>,
  );
  // Models the committed deletion while a GitHub request was outside the repository lock.
  const hide = () => {
    issue.deletedAt = new Date();
    job.status = 'FAILED';
  };
  return { worker, issue, job, tx, realtime, github, gh, hide };
}

describe('hidden issues and GitHub worker', () => {
  it('resumes the original paused job without creating a duplicate or resetting retries', async () => {
    const f = fixture();
    const project = await f.tx.repository.findUniqueOrThrow();
    const paused = { ...project, githubSyncEnabled: false };
    f.tx.repository.findUniqueOrThrow.mockResolvedValue(paused);
    f.job.retryCount = 2;
    try {
      await f.worker.process('job');
      expect(f.github.updateIssue).not.toHaveBeenCalled();
      expect(f.job.status).toBe('PENDING');
      paused.githubSyncEnabled = true;
      await f.worker.process('job');
      expect(f.github.updateIssue).toHaveBeenCalledTimes(1);
      expect(f.github.createIssue).not.toHaveBeenCalled();
      expect(f.job.status).toBe('SUCCEEDED');
      expect(f.job.retryCount).toBe(2);
    } finally {
      await f.worker.onModuleDestroy();
    }
  });
  it.each(['PENDING', 'PROCESSING', 'RETRY_WAIT'])(
    'does not claim a %s job after its project is paused, preserving retry state',
    async (status) => {
      const f = fixture();
      f.job.status = status;
      f.job.retryCount = 3;
      const project = await f.tx.repository.findUniqueOrThrow();
      f.tx.repository.findUniqueOrThrow.mockResolvedValue({ ...project, githubSyncEnabled: false });
      try {
        await f.worker.process('job');
        expect(f.tx.syncJob.update).not.toHaveBeenCalled();
        expect(f.job.retryCount).toBe(3);
        expect(f.job.status).toBe(status);
        expect(f.github.requireWrite).not.toHaveBeenCalled();
        expect(f.github.updateIssue).not.toHaveBeenCalled();
      } finally {
        await f.worker.onModuleDestroy();
      }
    },
  );
  it('does not claim or send a previously hidden issue to GitHub', async () => {
    const f = fixture();
    f.issue.deletedAt = new Date();
    try {
      await f.worker.process('job');
      expect(f.github.requireWrite).not.toHaveBeenCalled();
      expect(f.github.updateIssue).not.toHaveBeenCalled();
      expect(f.job.status).toBe('FAILED');
      expect(f.realtime.emitIssueUpdated).not.toHaveBeenCalled();
    } finally {
      await f.worker.onModuleDestroy();
    }
  });
  it('does not update, requeue or publish a tombstone after an in-flight response succeeds', async () => {
    const f = fixture();
    f.github.updateIssue.mockImplementationOnce(async () => {
      f.hide();
      return f.gh;
    });
    try {
      await f.worker.process('job');
      expect(f.github.updateIssue).toHaveBeenCalledTimes(1);
      expect(f.tx.issue.update).not.toHaveBeenCalled();
      expect(f.issue.deletedAt).toBeInstanceOf(Date);
      expect(f.job.status).toBe('FAILED');
      expect(f.realtime.emitIssueUpdated).not.toHaveBeenCalled();
    } finally {
      await f.worker.onModuleDestroy();
    }
  });
  it('does not retry or publish a tombstone after an in-flight response fails', async () => {
    const f = fixture();
    f.github.updateIssue.mockImplementationOnce(async () => {
      f.hide();
      throw new Error('timeout');
    });
    try {
      await f.worker.process('job');
      expect(f.github.updateIssue).toHaveBeenCalledTimes(1);
      expect(f.tx.issue.update).not.toHaveBeenCalled();
      expect(f.job.status).toBe('FAILED');
      expect(f.realtime.emitIssueUpdated).not.toHaveBeenCalled();
    } finally {
      await f.worker.onModuleDestroy();
    }
  });
});
