import 'reflect-metadata';

import { plainToInstance } from 'class-transformer';

import { validate } from 'class-validator';

import { describe, expect, it, vi } from 'vitest';

import { CreateIssueDto } from '../dto/create-issue.dto.js';

import { UpdateIssueDto } from '../dto/update-issue.dto.js';

import { IssueListQuery } from '../dto/issue-list.dto.js';

import { IssuesService } from '../services/issues.service.js';

import type { User } from '../../generated/prisma/client.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

import type { GithubService } from '../../github/services/github.service.js';

import type { AccessService } from '../../access/services/access.service.js';

import type { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

import type { EmbeddingService } from '../../ai/services/embedding.service.js';

describe('Issue priority contract', () => {
  it('whitelists all five priorities but rejects null, numbers and unknown values for writes', async () => {
    for (const Dto of [CreateIssueDto, UpdateIssueDto]) {
      for (const priority of ['low', 'normal', 'high', 'urgent', 'immediate', undefined]) {
        const dto = plainToInstance(Dto, {
          title: 'Task',
          trackerId: '10000000-0000-4000-8000-000000000100',
          priority,
        });
        expect(await validate(dto, { whitelist: true })).toEqual([]);
        expect(dto.priority).toBe(priority);
      }
      for (const priority of [null, 'critical', 'HIGH', 3, '']) {
        expect(await validate(plainToInstance(Dto, { priority }))).toEqual(
          expect.arrayContaining([expect.objectContaining({ property: 'priority' })]),
        );
      }
    }
  });

  it('accepts priority sorting/filtering and rejects invalid sort input', async () => {
    expect(
      await validate(
        plainToInstance(IssueListQuery, {
          priority: 'urgent',
          sortBy: 'priority',
          sortOrder: 'asc',
          page: '2',
        }),
        { whitelist: true },
      ),
    ).toEqual([]);
    expect(
      await validate(
        plainToInstance(IssueListQuery, {
          priority: 'critical',
          sortBy: 'sql',
          sortOrder: 'other',
        }),
      ),
    ).toHaveLength(3);
  });

  it('sorts the database result before pagination, with deterministic ties and project scoping', async () => {
    const db = {
      issue: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) },
    };
    const access = { requireMember: vi.fn() };
    const service = new IssuesService(
      db as unknown as PrismaService,
      {} as GithubService,
      access as unknown as AccessService,
      {} as RealtimeGateway,
      {} as EmbeddingService,
    );
    const user = { id: 'viewer' } as User;
    await service.list(user, 'project', { page: 2, limit: 20, priority: 'urgent' });
    expect(access.requireMember).toHaveBeenCalledWith(user, 'project');
    expect(db.issue.findMany.mock.calls[1][0]).toMatchObject({
      where: { repoId: 'project', deletedAt: null, priority: 'urgent' },
      orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
      skip: 20,
      take: 20,
    });
    await service.list(user, 'project', { sortBy: 'priority', sortOrder: 'asc' });
    expect(db.issue.findMany.mock.calls[3][0].orderBy[0]).toEqual({ priority: 'asc' });
  });

  it('does not read data if membership fails', async () => {
    const db = { issue: { findMany: vi.fn() } };
    const service = new IssuesService(
      db as unknown as PrismaService,
      {} as GithubService,
      {
        requireMember: vi.fn().mockRejectedValue(new Error('Forbidden')),
      } as unknown as AccessService,
      {} as RealtimeGateway,
      {} as EmbeddingService,
    );
    await expect(service.list({ id: 'outsider' } as User, 'project')).rejects.toThrow('Forbidden');
    expect(db.issue.findMany).not.toHaveBeenCalled();
  });
});
