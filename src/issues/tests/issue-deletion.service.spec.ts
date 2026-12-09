import { ForbiddenException, NotFoundException } from '@nestjs/common';

import { describe, expect, it, vi } from 'vitest';

import { CollaborationAccess } from '../../collaboration/services/collaboration-access.service.js';

import type { User } from '../../generated/prisma/client.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

import type { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

import { IssueDeletionService } from '../services/issue-deletion.service.js';

function fixture() {
  const user = { id: 'owner' } as User;
  const member = { userId: user.id, isActive: true, role: 'OWNER', canDeleteIssues: false };
  const issue = { id: 'issue', repoId: 'project', deletedAt: null as Date | null };
  let child: { id: string; repoId: string; parentId: string; deletedAt: Date | null } | null = null;
  const jobs = [{ issueId: issue.id, status: 'PENDING', nextRetryAt: new Date() }];
  const emails = [
    {
      issueId: issue.id,
      repositoryId: 'project',
      status: 'PENDING',
      leaseToken: 'lease',
      leaseUntil: new Date(),
    },
    {
      issueId: issue.id,
      repositoryId: 'project',
      status: 'PROCESSING',
      leaseToken: 'lease',
      leaseUntil: new Date(),
    },
    {
      issueId: issue.id,
      repositoryId: 'project',
      status: 'SENT',
      leaseToken: null,
      leaseUntil: null,
    },
    {
      issueId: 'other',
      repositoryId: 'project',
      status: 'PENDING',
      leaseToken: null,
      leaseUntil: null,
    },
  ];
  const matches = (row: object, where: object) =>
    Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value);
  const tx = {
    repository: { findUnique: vi.fn(async () => ({ id: 'project', providerType: 'GITHUB' })) },
    repositoryMember: { findUnique: vi.fn(async () => member) },
    issue: {
      findFirst: vi.fn(
        async ({ where }) =>
          [issue, ...(child ? [child] : [])].find((row) => matches(row, where)) ?? null,
      ),
      update: vi.fn(async ({ data }) => Object.assign(issue, data)),
      delete: vi.fn(),
    },
    syncJob: {
      updateMany: vi.fn(async ({ where, data }) => {
        for (const job of jobs)
          if (job.issueId === where.issueId && where.status.in.includes(job.status))
            Object.assign(job, data);
        return { count: 1 };
      }),
    },
    notificationEmailOutbox: {
      updateMany: vi.fn(async ({ where, data }) => {
        for (const email of emails)
          if (matches(email, where.notification) && where.status.in.includes(email.status))
            Object.assign(email, data);
        return { count: 2 };
      }),
    },
    worklog: { deleteMany: vi.fn() },
    comment: { deleteMany: vi.fn() },
    issueStatusHistory: { deleteMany: vi.fn() },
    $queryRaw: vi.fn(async () => [{ id: 'project' }]),
  };
  const prisma = { ...tx, $transaction: vi.fn(async (fn: (db: typeof tx) => unknown) => fn(tx)) };
  const access = new CollaborationAccess(prisma as unknown as PrismaService);
  const realtime = { emitIssueDeleted: vi.fn() };
  const service = new IssueDeletionService(access, realtime as unknown as RealtimeGateway);
  return {
    service,
    user,
    member,
    issue,
    tx,
    prisma,
    realtime,
    jobs,
    emails,
    child: (deletedAt: Date | null) => {
      child = { id: 'child', repoId: 'project', parentId: 'issue', deletedAt };
    },
  };
}

describe('M7 issue deletion', () => {
  it.each(['OWNER', 'MEMBER'])(
    'allows active %s to delete any issue in the Project, regardless of authorship or GitHub permissions',
    async (role) => {
      const f = fixture();
      f.member.role = role;
      f.member.canDeleteIssues = role === 'MEMBER';
      await expect(f.service.remove(f.user, 'project', 'issue')).resolves.toEqual({ id: 'issue' });
      expect(f.tx.issue.update).toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    'rejects a Member without a grant, including revocation under lock (%s)',
    async (revokeUnderLock) => {
      const f = fixture();
      f.member.role = 'MEMBER';
      f.member.canDeleteIssues = revokeUnderLock;
      if (revokeUnderLock)
        f.tx.$queryRaw.mockImplementationOnce(async () => {
          f.member.canDeleteIssues = false;
          return [{ id: 'project' }];
        });
      await expect(f.service.remove(f.user, 'project', 'issue')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(f.tx.issue.update).not.toHaveBeenCalled();
      expect(f.tx.syncJob.updateMany).not.toHaveBeenCalled();
    },
  );
  it('rejects inactive and foreign memberships', async () => {
    for (const changes of [{ isActive: false }, { userId: 'someone-else' }]) {
      const f = fixture();
      Object.assign(f.member, changes);
      await expect(f.service.remove(f.user, 'project', 'issue')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    }
  });
  it('rechecks active membership after acquiring the project lock', async () => {
    const f = fixture();
    f.tx.$queryRaw.mockImplementationOnce(async () => {
      f.member.isActive = false;
      return [{ id: 'project' }];
    });
    await expect(f.service.remove(f.user, 'project', 'issue')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(f.tx.$queryRaw).toHaveBeenCalled();
    expect(f.tx.issue.update).not.toHaveBeenCalled();
  });
  it('scopes issue lookup to the authorized project, including repeated deletes', async () => {
    const f = fixture();
    await expect(f.service.remove(f.user, 'other-project', 'issue')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    f.issue.deletedAt = new Date();
    await expect(f.service.remove(f.user, 'other-project', 'issue')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(f.realtime.emitIssueDeleted).not.toHaveBeenCalled();
  });
  it('rejects a parent with a visible child before any writes', async () => {
    const f = fixture();
    f.child(null);
    await expect(f.service.remove(f.user, 'project', 'issue')).rejects.toMatchObject({
      response: { code: 'ISSUE_HAS_ACTIVE_CHILDREN' },
    });
    expect(f.tx.issue.update).not.toHaveBeenCalled();
    expect(f.tx.syncJob.updateMany).not.toHaveBeenCalled();
  });
  it('allows a parent whose children are all hidden', async () => {
    const f = fixture();
    f.child(new Date());
    await expect(f.service.remove(f.user, 'project', 'issue')).resolves.toEqual({ id: 'issue' });
  });
  it('retains history, cancels only queued issue work, and emits once after commit', async () => {
    const f = fixture();
    f.realtime.emitIssueDeleted.mockImplementation(() => {
      expect(f.issue.deletedAt).toBeInstanceOf(Date);
      expect(f.jobs[0].status).toBe('FAILED');
      expect(f.emails[0].status).toBe('CANCELED');
    });
    await f.service.remove(f.user, 'project', 'issue');
    expect(f.tx.issue.update).toHaveBeenCalledWith({
      where: { id: 'issue' },
      data: { deletedAt: expect.any(Date) },
    });
    expect(f.tx.issue.delete).not.toHaveBeenCalled();
    expect(f.tx.worklog.deleteMany).not.toHaveBeenCalled();
    expect(f.tx.comment.deleteMany).not.toHaveBeenCalled();
    expect(f.tx.issueStatusHistory.deleteMany).not.toHaveBeenCalled();
    expect(f.emails.map((e) => e.status)).toEqual(['CANCELED', 'CANCELED', 'SENT', 'PENDING']);
    expect(f.emails[1]).toMatchObject({ leaseToken: null, leaseUntil: null });
    expect(f.realtime.emitIssueDeleted).toHaveBeenCalledExactlyOnceWith('project', 'issue');
  });
  it('is idempotent without replacing deletedAt or repeating side effects', async () => {
    const f = fixture();
    await f.service.remove(f.user, 'project', 'issue');
    const first = f.issue.deletedAt;
    await expect(f.service.remove(f.user, 'project', 'issue')).resolves.toEqual({ id: 'issue' });
    expect(f.issue.deletedAt).toBe(first);
    expect(f.tx.issue.update).toHaveBeenCalledTimes(1);
    expect(f.tx.notificationEmailOutbox.updateMany).toHaveBeenCalledTimes(1);
    expect(f.realtime.emitIssueDeleted).toHaveBeenCalledTimes(1);
  });
  it('does not publish a deletion when its transaction fails', async () => {
    const f = fixture();
    f.tx.notificationEmailOutbox.updateMany.mockRejectedValueOnce(
      new Error('database unavailable'),
    );
    await expect(f.service.remove(f.user, 'project', 'issue')).rejects.toThrow(
      'database unavailable',
    );
    expect(f.realtime.emitIssueDeleted).not.toHaveBeenCalled();
  });
});
