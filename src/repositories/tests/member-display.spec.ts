import { describe, expect, it, vi } from 'vitest';

import { MembersService } from '../services/members.service.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

describe('Project member display profiles', () => {
  it('prefers the custom display name, then the provider name, then membership login without changing identity', async () => {
    const row = {
      id: 'membership',
      userId: 'user',
      login: 'username',
      avatarUrl: 'existing-avatar',
      githubUserId: 42n,
      role: 'MEMBER',
      isActive: true,
    };
    const cases = [
      { user: { displayName: 'Custom name', name: 'Google name' }, expected: 'Custom name' },
      { user: { displayName: null, name: 'Google name' }, expected: 'Google name' },
      { user: { displayName: '', name: 'GitHub name' }, expected: 'GitHub name' },
      { user: { displayName: '  ', name: '  GitHub name  ' }, expected: 'GitHub name' },
      { user: { displayName: null, name: null }, expected: 'username' },
      { user: null, expected: 'username' },
    ];
    const prisma = {
      repositoryMember: {
        findMany: vi.fn(async () => cases.map(({ user }) => ({ ...row, user }))),
      },
    };
    const members = new MembersService(
      prisma as unknown as PrismaService,
      {} as never,
      {} as never,
    );
    const result = await members.list('project');
    expect(result.map((member) => member.displayName)).toEqual(
      cases.map(({ expected }) => expected),
    );
    expect(
      result.every(
        (member) =>
          member.login === 'username' && member.userId === 'user' && member.githubUserId === '42',
      ),
    ).toBe(true);
    expect(result.every((member) => !('user' in member) && !('email' in member))).toBe(true);
    expect(prisma.repositoryMember.findMany).toHaveBeenCalledWith({
      where: { repositoryId: 'project' },
      orderBy: [{ role: 'asc' }, { login: 'asc' }],
      include: { user: { select: { displayName: true, name: true } } },
    });
  });
  it('reads the current name on each listing without requiring GitHub sync or copying names into memberships', async () => {
    const user = { displayName: 'Before', name: 'Provider name' };
    const prisma = {
      repositoryMember: {
        findMany: vi.fn(async () => [{ login: 'login', user, githubUserId: null }]),
      },
    };
    const github = { listMembers: vi.fn() };
    const service = new MembersService(
      prisma as unknown as PrismaService,
      github as never,
      {} as never,
    );
    expect((await service.list('local-project'))[0].displayName).toBe('Before');
    user.displayName = 'After';
    expect((await service.list('github-project'))[0].displayName).toBe('After');
    expect(github.listMembers).not.toHaveBeenCalled();
  });
});
