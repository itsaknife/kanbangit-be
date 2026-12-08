import 'reflect-metadata';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ConfigService } from '@nestjs/config';

import { ForbiddenException, ValidationPipe } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';

import { Test } from '@nestjs/testing';

import { plainToInstance } from 'class-transformer';

import { validateSync } from 'class-validator';

import request from 'supertest';

import { RequestError } from 'octokit';

import type { Repository, User } from '../../generated/prisma/client.js';

import { AccessService } from '../../access/services/access.service.js';

import { GithubService } from '../../github/services/github.service.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import { GithubExceptionFilter } from '../../common/filters/github-exception.filter.js';

import { GithubInvitationsService } from '../services/github-invitations.service.js';

import { GithubInvitationsController } from '../controllers/github-invitations.controller.js';
import { InviteGithubMemberDto } from '../dto/github-invitations-controller.dto.js';

const user = { id: 'owner' } as User;

const projectId = '10000000-0000-4000-8000-000000000001';

const invitation = {
  id: 123,
  invitee: { id: 2, login: 'new-user', avatar_url: 'avatar' },
  created_at: '2026-11-23T01:00:00Z',
  expired: false,
};

const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });

function fixture() {
  const project = {
    id: projectId,
    providerType: 'GITHUB',
    owner: 'repo-owner',
    name: 'repo',
    githubId: 99n,
  } as Repository;
  const access = { requireConnectedOwner: vi.fn(async () => ({ connected: project })) };
  const get = vi.fn(async () => ({
    data: { id: 99, owner: { type: 'User' }, permissions: { admin: true } },
  }));
  const listInvitations = vi.fn();
  const getByUsername = vi.fn(async () => ({ data: { id: 2, login: 'new-user', type: 'User' } }));
  const checkCollaborator = vi.fn(async () => {
    throw notFound();
  });
  const addCollaborator = vi.fn(async () => ({ status: 201, data: invitation }));
  const deleteInvitation = vi.fn(async () => ({}));
  const paginate = vi.fn(async () => [] as (typeof invitation)[]);
  const client = {
    rest: {
      repos: { get, listInvitations, checkCollaborator, addCollaborator, deleteInvitation },
      users: { getByUsername },
    },
    paginate,
  };
  const github = new GithubService(new ConfigService() as never, {} as never);
  vi.spyOn(github, 'client').mockResolvedValue(client as never);
  const service = new GithubInvitationsService(access as unknown as AccessService, github);
  return {
    service,
    access,
    project,
    get,
    getByUsername,
    checkCollaborator,
    addCollaborator,
    deleteInvitation,
    paginate,
    listInvitations,
  };
}

describe('GitHub invitations without local membership writes', () => {
  it('lists every GitHub page, excludes expired invitations and returns only safe DTO fields', async () => {
    const f = fixture();
    f.paginate.mockResolvedValue([invitation, { ...invitation, id: 124, expired: true }]);
    expect(await f.service.list(user, projectId)).toEqual([
      { id: 123, login: 'new-user', avatarUrl: 'avatar', createdAt: invitation.created_at },
    ]);
    expect(f.paginate).toHaveBeenCalledWith(f.listInvitations, {
      owner: 'repo-owner',
      repo: 'repo',
      per_page: 100,
    });
  });
  it.each(['list', 'invite', 'cancel'] as const)(
    'rejects non Owners before contacting GitHub: %s',
    async (operation) => {
      const f = fixture();
      f.access.requireConnectedOwner.mockRejectedValue(new ForbiddenException());
      const result =
        operation === 'list'
          ? f.service.list(user, projectId)
          : operation === 'invite'
            ? f.service.invite(user, projectId, 'new-user')
            : f.service.cancel(user, projectId, 123);
      await expect(result).rejects.toThrow(ForbiddenException);
      expect(f.get).not.toHaveBeenCalled();
    },
  );
  it('rejects local Projects before contacting GitHub', async () => {
    const f = fixture();
    f.project.providerType = 'KANBANGIT';
    await expect(f.service.invite(user, projectId, 'new-user')).rejects.toThrow('Project GitHub');
    expect(f.get).not.toHaveBeenCalled();
  });
  it.each(['no-admin', 'organization', 'wrong-repository'])(
    'requires live GitHub admin on the exact personal repository: %s',
    async (reason) => {
      const f = fixture();
      f.get.mockResolvedValue({
        data: {
          id: reason === 'wrong-repository' ? 100 : 99,
          owner: { type: reason === 'organization' ? 'Organization' : 'User' },
          permissions: { admin: reason !== 'no-admin' },
        },
      });
      await expect(f.service.invite(user, projectId, 'new-user')).rejects.toThrow();
      expect(f.addCollaborator).not.toHaveBeenCalled();
    },
  );
  it('sends a username invitation only after both authorization checks; never writes memberships', async () => {
    const f = fixture();
    expect(await f.service.invite(user, projectId, 'New-User')).toMatchObject({
      status: 'INVITED',
      invitation: { id: 123 },
    });
    expect(f.access.requireConnectedOwner).toHaveBeenCalledWith(user, projectId);
    expect(f.getByUsername).toHaveBeenCalledWith({ username: 'New-User' });
    expect(f.addCollaborator).toHaveBeenCalledWith({
      owner: 'repo-owner',
      repo: 'repo',
      username: 'new-user',
    });
  });
  it('does not change existing collaborator permissions', async () => {
    const f = fixture();
    f.checkCollaborator.mockResolvedValue(undefined as never);
    expect(await f.service.invite(user, projectId, 'new-user')).toEqual({
      status: 'ALREADY_MEMBER',
      invitation: null,
    });
    expect(f.addCollaborator).not.toHaveBeenCalled();
  });
  it('returns the existing pending invitation without sending a second invitation', async () => {
    const f = fixture();
    f.paginate.mockResolvedValue([invitation]);
    expect(await f.service.invite(user, projectId, 'NEW-USER')).toMatchObject({
      status: 'INVITED',
      invitation: { id: 123 },
    });
    expect(f.addCollaborator).not.toHaveBeenCalled();
  });
  it('handles a collaborator accepting concurrently without treating 204 as an invitation', async () => {
    const f = fixture();
    f.addCollaborator.mockResolvedValue({ status: 204, data: undefined as never });
    expect(await f.service.invite(user, projectId, 'new-user')).toEqual({
      status: 'ALREADY_MEMBER',
      invitation: null,
    });
  });
  it('does not hide token/rate-limit errors as a missing collaborator', async () => {
    const f = fixture();
    f.checkCollaborator.mockRejectedValue(
      Object.assign(new Error('Rate limited'), { status: 403 }),
    );
    await expect(f.service.invite(user, projectId, 'new-user')).rejects.toThrow('Rate limited');
    expect(f.addCollaborator).not.toHaveBeenCalled();
  });
  it('rejects bot accounts and missing GitHub credentials', async () => {
    const f = fixture();
    f.getByUsername.mockResolvedValue({ data: { id: 2, login: 'bot', type: 'Bot' } });
    await expect(f.service.invite(user, projectId, 'bot')).rejects.toThrow('cá nhân');
    expect(f.addCollaborator).not.toHaveBeenCalled();
    const github = new GithubService(
      new ConfigService() as never,
      { authIdentity: { findUnique: async () => null } } as never,
    );
    await expect(github.listRepositoryInvitations(user, f.project)).rejects.toThrow(
      'liên kết lại GitHub',
    );
  });
  it('cancels only pending invitations in the scoped repository', async () => {
    const f = fixture();
    f.paginate.mockResolvedValue([invitation]);
    await expect(f.service.cancel(user, projectId, 123)).resolves.toEqual({ id: 123 });
    expect(f.deleteInvitation).toHaveBeenCalledWith({
      owner: 'repo-owner',
      repo: 'repo',
      invitation_id: 123,
    });
    await expect(f.service.cancel(user, projectId, 999)).rejects.toThrow('không còn chờ');
    expect(f.deleteInvitation).toHaveBeenCalledTimes(1);
  });
  it('does not cancel expired/accepted invitations or suppress GitHub failure', async () => {
    const f = fixture();
    f.paginate.mockResolvedValue([{ ...invitation, expired: true }]);
    await expect(f.service.cancel(user, projectId, 123)).rejects.toThrow('không còn chờ');
    expect(f.deleteInvitation).not.toHaveBeenCalled();
    f.paginate.mockResolvedValue([invitation]);
    f.deleteInvitation.mockRejectedValue(new Error('GitHub down'));
    await expect(f.service.cancel(user, projectId, 123)).rejects.toThrow('GitHub down');
  });
});

describe('GitHub invitation HTTP contract', () => {
  let app: INestApplication;
  const service = {
    list: vi.fn(async () => []),
    invite: vi.fn(async () => ({ status: 'INVITED', invitation: null })),
    cancel: vi.fn(async () => ({ id: 123 })),
  };
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [GithubInvitationsController],
      providers: [{ provide: GithubInvitationsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: {
          switchToHttp: () => {
            getRequest: () => { headers: Record<string, string>; user?: User };
          };
        }) => {
          const req = context.switchToHttp().getRequest();
          if (req.headers.authorization !== 'test') return false;
          req.user = user;
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new GithubExceptionFilter());
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });
  const url = `/projects/${projectId}/github-invitations`;
  it('requires authentication and validates Project UUID', async () => {
    await request(app.getHttpServer()).get(url).expect(403);
    await request(app.getHttpServer())
      .get('/projects/bad-id/github-invitations')
      .set('Authorization', 'test')
      .expect(400);
  });
  it.each(['', 'user@example.com', '-user', 'user-', 'two--hyphens', 'a'.repeat(40), 42])(
    'rejects invalid usernames: %s',
    async (username) => {
      await request(app.getHttpServer())
        .post(url)
        .set('Authorization', 'test')
        .send({ username })
        .expect(400);
    },
  );
  it('trims username and strips unrelated local member fields', async () => {
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', 'test')
      .send({ username: ' new-user ', userId: 'victim', permission: 'admin' })
      .expect(201);
    expect(service.invite).toHaveBeenLastCalledWith(user, projectId, 'new-user');
  });
  it.each(['0', '-1', 'NaN', '1.5', '9007199254740992'])(
    'rejects invalid invitation IDs: %s',
    async (id) => {
      await request(app.getHttpServer())
        .delete(`${url}/${id}`)
        .set('Authorization', 'test')
        .expect(400);
    },
  );
  it('uses the scoped numeric invitation ID for cancellation', async () => {
    await request(app.getHttpServer())
      .delete(`${url}/123`)
      .set('Authorization', 'test')
      .expect(200);
    expect(service.cancel).toHaveBeenLastCalledWith(user, projectId, 123);
  });
  it.each([403, 429])('returns an actionable rate limit response for GitHub %s', async (status) => {
    service.list.mockRejectedValueOnce(
      new RequestError('API rate limit exceeded', status, {
        request: {
          method: 'GET',
          url: 'https://api.github.com/repos/owner/repo/invitations',
          headers: {},
        },
      }),
    );
    const response = await request(app.getHttpServer())
      .get(url)
      .set('Authorization', 'test')
      .expect(429);
    expect(response.body.message).toContain('giới hạn');
  });
});

it('username transformation preserves case and accepts valid usernames', () => {
  const dto = plainToInstance(InviteGithubMemberDto, { username: ' New-User ' });
  expect(dto.username).toBe('New-User');
  expect(validateSync(dto)).toEqual([]);
});
