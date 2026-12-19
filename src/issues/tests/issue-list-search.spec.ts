import { describe, expect, it, vi } from 'vitest';
import { IssuesService } from '../services/issues.service.js';

describe('Issue list search filters', () => {
  it('matches issueCode exactly and title by case-insensitive substring in the Project scope', async () => {
    const findMany = vi.fn(async () => []);
    const prisma = {
      issue: {
        findMany,
        count: vi.fn(async () => 0),
      },
    };
    const access = { requireMember: vi.fn(async () => ({})) };
    const service = new IssuesService(
      prisma as never,
      {} as never,
      access as never,
      {} as never,
      {} as never,
    );

    await service.list({ id: 'user' } as never, 'project', {
      issueCode: 'TASK-011',
      title: 'login',
      page: 1,
      limit: 20,
    });

    expect(findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          repoId: 'project',
          deletedAt: null,
          issueCode: { equals: 'TASK-011', mode: 'insensitive' },
          title: { contains: 'login', mode: 'insensitive' },
        }),
      }),
    );
  });
});
