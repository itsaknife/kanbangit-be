import { createHmac, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';

import { ValidationPipe } from '@nestjs/common';

import { Test } from '@nestjs/testing';

import { RequestError } from 'octokit';

import cookieParser from 'cookie-parser';

import request from 'supertest';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../app.module.js';

import { SessionService } from '../auth/services/session.service.js';

import { encrypt } from '../common/utils/crypto.js';

import { IssueState, IssueStatus } from '../generated/prisma/client.js';

import { GithubService } from '../github/services/github.service.js';

import type { GithubRepo } from '../github/types/github.types.js';

import { PrismaService } from '../prisma/services/prisma.service.js';

import { RealtimeGateway } from '../realtime/gateways/realtime.gateway.js';

// ConfigModule đọc biến môi trường ngay khi import AppModule, nên phải đặt trước (hoisted)
const { WEBHOOK_SECRET, ENCRYPTION_KEY } = vi.hoisted(() => {
  const secrets = {
    WEBHOOK_SECRET: 'test-webhook-secret',
    ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
  };
  Object.assign(process.env, {
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    GITHUB_CLIENT_ID: 'id',
    GITHUB_CLIENT_SECRET: 'secret',
    GITHUB_WEBHOOK_SECRET: secrets.WEBHOOK_SECRET,
    JWT_SECRET: 'a-long-enough-secret',
    TOKEN_ENCRYPTION_KEY: secrets.ENCRYPTION_KEY,
    WEBHOOK_URL: 'https://smee.io/test',
  });
  return secrets;
});

const user = {
  id: '10000000-0000-4000-8000-000000000001',
  githubId: 1n,
  login: 'huy',
  name: 'Huy',
  avatarUrl: 'https://a/huy.png',
  displayName: null,
  customAvatarUrl: null,
  accessToken: encrypt('gho_fake', ENCRYPTION_KEY),
};

const repoAsMember: GithubRepo = {
  id: 100,
  name: 'app',
  owner: 'huy',
  fullName: 'huy/app',
  description: null,
  isPrivate: false,
  openIssuesCount: 0,
  canManage: false,
};

/** Database giả lưu trong bộ nhớ, đủ cho các thao tác mà test cần. */
function createFakePrisma() {
  const issues = new Map<string, Record<string, any>>();
  const deliveries = new Map<string, unknown>();
  const key = (repoId: string, number: number) => `${repoId}#${number}`;
  const db = {
    user: { findUnique: vi.fn(async () => user), findFirst: vi.fn(async () => user) },
    authIdentity: { findMany: vi.fn(async () => []) },
    repositoryMember: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => ({ role: 'MEMBER', isActive: true, userId: user.id })),
      findMany: vi.fn(async () => [
        {
          id: 'member-id',
          githubUserId: 2n,
          login: 'guest',
          userId: null,
          role: 'MEMBER',
          isActive: true,
        },
      ]),
    },
    repository: {
      findUnique: vi.fn(async ({ where }: any) =>
        where.id === '10000000-0000-4000-8000-000000000100' || where.githubId === 100n
          ? {
              id: '10000000-0000-4000-8000-000000000100',
              githubId: 100n,
              owner: 'huy',
              name: 'app',
              fullName: 'huy/app',
              importCompleted: true,
              isPrivate: false,
              description: null,
            }
          : null,
      ),
      findMany: vi.fn(async () => [{ id: '10000000-0000-4000-8000-000000000100' }]),
    },
    tracker: {
      findFirst: vi.fn(async () => ({ id: 'tracker', prefix: 'TASK', nextSequence: 1 })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: vi.fn(async () => ({ id: 'tracker', prefix: 'TASK', nextSequence: 2 })),
    },
    issue: {
      findFirst: vi.fn(async ({ where }: any) => {
        const matches = (row: Record<string, any>, filter: Record<string, any>): boolean =>
          Object.entries(filter).every(([field, value]) => {
            if (field === 'OR')
              return value.some((branch: Record<string, any>) => matches(row, branch));
            if (value === null) return row[field] == null;
            if (typeof value === 'object' && value !== null && 'not' in value)
              return value.not === null ? row[field] != null : row[field] !== value.not;
            return row[field] === value;
          });
        return [...issues.values()].find((row) => matches(row, where)) ?? null;
      }),
      findMany: vi.fn(async () => [...issues.values()]),
      count: vi.fn(async () => 2),
      create: vi.fn(async ({ data }: any) => {
        const saved = {
          id: 'issue-id',
          syncStatus: 'SYNCED',
          syncVersion: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
          endDate: null,
          assigneeId: null,
          ...data,
        };
        issues.set(key(data.repoId, data.number), saved);
        return saved;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const old = [...issues.values()].find((i) => i.id === where.id);
        if (!old) throw new Error('missing issue');
        const saved = { ...old, ...data, updatedAt: new Date() };
        issues.set(key(saved.repoId, saved.number), saved);
        return saved;
      }),
      findUnique: vi.fn(
        async ({ where }: any) =>
          issues.get(key(where.repoId_number.repoId, where.repoId_number.number)) ?? null,
      ),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const k = key(where.repoId_number.repoId, where.repoId_number.number);
        const saved = { id: issues.size + 1, ...(issues.get(k) ?? create), ...update };
        issues.set(k, saved);
        return saved;
      }),
      deleteMany: vi.fn(async ({ where }: any) => ({
        count: issues.delete(key(where.repoId, where.number)) ? 1 : 0,
      })),
      groupBy: vi.fn(async () => [{ repoId: 100, _count: { _all: 2 } }]),
    },
    issueStatusHistory: { create: vi.fn(async ({ data }: any) => data) },
    notificationEmailOutbox: { updateMany: vi.fn(async () => ({ count: 0 })) },
    notificationPreference: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    notificationReceipt: { findUnique: vi.fn(async () => null) },
    notification: {
      createMany: vi.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: vi.fn(async () => ({ id: 'notification-id' })),
    },
    webhookEvent: {
      findUnique: vi.fn(async ({ where }: any) => deliveries.get(where.githubDeliveryId) ?? null),
      create: vi.fn(async ({ data }: any) => {
        deliveries.set(data.githubDeliveryId, data);
        return data;
      }),
    },
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
  };
  return { ...db, $transaction: vi.fn(async (fn: (tx: typeof db) => unknown) => fn(db)) };
}

function githubIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: 3_000_000_001,
    number: 5,
    title: 'Lỗi đăng nhập',
    body: 'mô tả',
    state: 'open',
    labels: [{ name: 'bug', color: 'd73a4a' }],
    assignees: [],
    user: { login: 'lan', avatar_url: 'https://a/lan.png' },
    html_url: 'https://github.com/huy/app/issues/5',
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-02T00:00:00Z',
    closed_at: null,
    ...overrides,
  };
}

describe('ứng dụng', () => {
  let app: INestApplication;
  let cookie: string;
  let prisma: ReturnType<typeof createFakePrisma>;
  const realtime = {
    emitIssueCreated: vi.fn(),
    emitIssueUpdated: vi.fn(),
    emitIssueDeleted: vi.fn(),
  };
  const getAuthenticated = vi.fn(async () => ({ data: { id: 1 } }));
  const github = {
    listRepos: vi.fn(async () => [repoAsMember]),
    client: vi.fn(() => ({ rest: { users: { getAuthenticated } } })),
  };

  beforeAll(async () => {
    prisma = createFakePrisma();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(GithubService)
      .useValue(github)
      .overrideProvider(RealtimeGateway)
      .useValue(realtime)
      .compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    cookie = `session=${await app.get(SessionService).sign(user.id)}`;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    github.listRepos.mockResolvedValue([repoAsMember]);
  });

  describe('đăng nhập', () => {
    it('từ chối khi chưa đăng nhập', async () => {
      const res = await request(app.getHttpServer()).get('/auth/me');
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Chưa đăng nhập');
    });

    it('trả thông tin người dùng khi đã đăng nhập, không lộ token', async () => {
      const res = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: '10000000-0000-4000-8000-000000000001',
        login: 'huy',
        name: 'Huy',
        avatarUrl: 'https://a/huy.png',
        displayName: null,
        customAvatarUrl: null,
        identities: [],
      });
    });

    it('keeps the local session usable when a separate GitHub credential is revoked', async () => {
      getAuthenticated.mockRejectedValueOnce(
        new RequestError('Bad credentials', 401, {
          request: { method: 'GET', url: 'https://api.github.com/user', headers: {} },
        }),
      );
      const res = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie);
      expect(res.status).toBe(200);
    });

    it('keeps a valid local session usable during GitHub outages', async () => {
      getAuthenticated.mockRejectedValueOnce(
        new RequestError('Unavailable', 503, {
          request: { method: 'GET', url: 'https://api.github.com/user', headers: {} },
        }),
      );
      const res = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: user.id, login: user.login });
    });

    it('chuyển hướng sang GitHub kèm state và đặt cookie chống giả mạo', async () => {
      const res = await request(app.getHttpServer()).get('/auth/github');
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('https://github.com/login/oauth/authorize');
      expect(res.headers.location).toContain('offline_access');
      expect(res.headers.location).toContain('repo+read%3Auser');
      expect(res.headers['set-cookie']?.[0]).toContain('oauth_GITHUB=');
    });

    it('callback có state sai thì quay về trang login, không đăng nhập', async () => {
      const res = await request(app.getHttpServer())
        .get('/auth/github/callback?code=abc&state=sai')
        .set('Cookie', 'oauth_state=dung');
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/login?error=invalid_state');
    });
  });

  describe('phân quyền owner', () => {
    it('lists members with string GitHub IDs and supports not-yet-registered users', async () => {
      const response = await request(app.getHttpServer())
        .get('/repositories/10000000-0000-4000-8000-000000000100/members')
        .set('Cookie', cookie);
      expect(response.status).toBe(200);
      expect(response.body[0]).toMatchObject({ githubUserId: '2', login: 'guest', userId: null });
      expect(response.body[0]).not.toHaveProperty('accessToken');
    });
    it('requires authentication for repository creation', async () => {
      expect(
        (
          await request(app.getHttpServer())
            .post('/repositories')
            .send({ name: 'demo', visibility: 'PUBLIC' })
        ).status,
      ).toBe(401);
    });
    it('validates create payload before invoking GitHub', async () => {
      expect(
        (
          await request(app.getHttpServer())
            .post('/repositories')
            .set('Cookie', cookie)
            .send({ name: '../bad', visibility: 'ORGANIZATION' })
        ).status,
      ).toBe(400);
    });
    it('denies member sync for non-owner', async () => {
      expect(
        (
          await request(app.getHttpServer())
            .post('/repositories/10000000-0000-4000-8000-000000000100/members/sync')
            .set('Cookie', cookie)
        ).status,
      ).toBe(403);
    });
    it('danh sách repo cho biết người dùng có phải owner không', async () => {
      const res = await request(app.getHttpServer()).get('/repositories').set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body[0]).toMatchObject({
        id: '10000000-0000-4000-8000-000000000100',
        isConnected: true,
        openIssuesCount: 2,
        canManage: false,
      });
    });

    it('thành viên thường không được kết nối repo', async () => {
      const res = await request(app.getHttpServer())
        .post('/repositories/10000000-0000-4000-8000-000000000100/connect')
        .set('Cookie', cookie);
      expect(res.status).toBe(403);
    });

    it('thành viên thường không được tạo báo cáo AI', async () => {
      const res = await request(app.getHttpServer())
        .post('/repositories/10000000-0000-4000-8000-000000000100/ai/weekly-summary')
        .set('Cookie', cookie)
        .send({});
      expect(res.status).toBe(403);
    });

    it('không thấy repo của người khác', async () => {
      const res = await request(app.getHttpServer())
        .get('/repositories/10000000-0000-4000-8000-000000000999/issues')
        .set('Cookie', cookie);
      expect(res.status).toBe(404);
    });
  });

  describe('lỗi từ GitHub', () => {
    const githubError = (status: number, message: string) =>
      new RequestError(message, status, {
        request: { method: 'GET', url: 'https://api.github.com/user/repos', headers: {} },
        response: { status, url: '', headers: {}, data: { message } },
      });

    it('token GitHub hết hạn thì yêu cầu kết nối lại mà không làm hết hạn session KanbanGit', async () => {
      github.listRepos.mockRejectedValueOnce(githubError(401, 'Bad credentials'));
      const res = await request(app.getHttpServer())
        .get('/repositories/available')
        .set('Cookie', cookie);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('GITHUB_REAUTH_REQUIRED');
      expect(res.body.message).toContain('kết nối lại GitHub');
    });

    it('hết giới hạn gọi GitHub thì trả 429', async () => {
      github.listRepos.mockRejectedValueOnce(githubError(403, 'API rate limit exceeded'));
      const res = await request(app.getHttpServer())
        .get('/repositories/available')
        .set('Cookie', cookie);
      expect(res.status).toBe(429);
    });
  });

  describe('kiểm tra dữ liệu gửi lên', () => {
    it('returns the default pagination envelope for HTTP issue lists', async () => {
      const repoId = '10000000-0000-4000-8000-000000000100';
      const issue = {
        id: '10000000-0000-4000-8000-000000000005',
        repoId,
        trackerId: '10000000-0000-4000-8000-000000000010',
        issueCode: 'TASK-001',
        number: null,
        title: 'Local issue',
        body: null,
        status: 'todo',
        state: 'open',
        labels: [],
        assignees: [],
        parentId: null,
        estimateMinutes: 30,
        syncStatus: 'PENDING_SYNC',
      };
      prisma.issue.findMany.mockResolvedValueOnce([issue]).mockResolvedValueOnce([issue]);
      prisma.issue.count.mockResolvedValueOnce(1);
      const res = await request(app.getHttpServer())
        .get(`/repositories/${repoId}/issues`)
        .set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        data: [{ id: issue.id, number: null, combinedEstimateMinutes: 30 }],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
      });
      expect(prisma.issue.findMany).toHaveBeenLastCalledWith({
        where: { repoId, deletedAt: null },
        orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
        skip: 0,
        take: 20,
      });
    });

    it('từ chối tiêu đề rỗng khi tạo issue', async () => {
      const res = await request(app.getHttpServer())
        .post('/repositories/10000000-0000-4000-8000-000000000100/issues')
        .set('Cookie', cookie)
        .send({ title: '' });
      expect(res.status).toBe(400);
    });

    it('từ chối trạng thái không hợp lệ khi kéo thẻ', async () => {
      const res = await request(app.getHttpServer())
        .patch(
          '/repositories/10000000-0000-4000-8000-000000000100/issues/10000000-0000-4000-8000-000000000005/status',
        )
        .set('Cookie', cookie)
        .send({ status: 'xong' });
      expect(res.status).toBe(400);
    });
  });

  describe('webhook từ GitHub', () => {
    const post = (event: string, payload: object, secret = WEBHOOK_SECRET) => {
      const body = JSON.stringify(payload);
      const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
      return request(app.getHttpServer())
        .post('/webhooks/github')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', event)
        .set('X-GitHub-Delivery', randomUUID())
        .set('X-Hub-Signature-256', signature)
        .send(body);
    };

    it('từ chối khi chữ ký sai', async () => {
      const res = await post('issues', { action: 'opened' }, 'secret-gia-mao');
      expect(res.status).toBe(401);
    });

    it('chấp nhận sự kiện ping', async () => {
      expect((await post('ping', { zen: 'ok' })).status).toBe(200);
    });

    it('issue mới: lưu và báo realtime; webhook lặp lại y hệt thì không báo lại', async () => {
      const payload = { action: 'opened', issue: githubIssue(), repository: { id: 100 } };

      expect((await post('issues', payload)).status).toBe(200);
      expect(realtime.emitIssueCreated).toHaveBeenCalledTimes(1);
      expect(realtime.emitIssueCreated.mock.calls[0]?.[1]).toMatchObject({
        number: 5,
        status: IssueStatus.todo,
      });

      expect((await post('issues', payload)).status).toBe(200);
      expect(realtime.emitIssueCreated).toHaveBeenCalledTimes(1);
      expect(realtime.emitIssueUpdated).not.toHaveBeenCalled();
    });

    it('GitHub close maps to closed and emits realtime', async () => {
      const closed = githubIssue({
        state: 'closed',
        closed_at: '2026-10-03T00:00:00Z',
        updated_at: '2026-10-03T00:00:00Z',
      });
      await post('issues', { action: 'closed', issue: closed, repository: { id: 100 } });
      expect(realtime.emitIssueUpdated).toHaveBeenCalledTimes(1);
      expect(realtime.emitIssueUpdated.mock.calls[0]?.[1]).toMatchObject({
        state: IssueState.closed,
        status: IssueStatus.closed,
      });
    });

    it('webhook đến muộn (cũ hơn dữ liệu đang lưu) thì bị bỏ qua', async () => {
      const stale = githubIssue({ title: 'Tiêu đề cũ', updated_at: '2026-10-01T12:00:00Z' });
      await post('issues', { action: 'edited', issue: stale, repository: { id: 100 } });
      expect(realtime.emitIssueUpdated).not.toHaveBeenCalled();
    });

    it('GitHub deletion preserves the local issue and marks it NEEDS_ATTENTION', async () => {
      await post('issues', {
        action: 'deleted',
        issue: githubIssue({ updated_at: '2026-10-04T00:00:00Z' }),
        repository: { id: 100 },
      });
      expect(realtime.emitIssueUpdated).toHaveBeenCalledWith(
        '10000000-0000-4000-8000-000000000100',
        expect.objectContaining({ number: 5, syncStatus: 'NEEDS_ATTENTION' }),
      );
      expect(realtime.emitIssueDeleted).not.toHaveBeenCalled();
    });

    it('bỏ qua repository chưa kết nối', async () => {
      const res = await post('issues', {
        action: 'opened',
        issue: githubIssue({ number: 9 }),
        repository: { id: 555 },
      });
      expect(res.status).toBe(200);
      expect(realtime.emitIssueCreated).not.toHaveBeenCalled();
    });

    it('does not update or publish a locally deleted issue from a later GitHub webhook', async () => {
      const repoId = '10000000-0000-4000-8000-000000000100';
      const hidden = await prisma.issue.create({
        data: {
          id: 'hidden-issue',
          repoId,
          number: 60,
          githubId: 6000n,
          deletedAt: new Date(),
          title: 'Hidden issue',
        },
      });
      prisma.issue.create.mockClear();
      const res = await post('issues', {
        action: 'edited',
        repository: { id: 100 },
        issue: githubIssue({ id: 6000, number: 60, title: 'Remote edit' }),
      });
      expect(res.status).toBe(200);
      expect(prisma.issue.update).not.toHaveBeenCalled();
      expect(prisma.issue.create).not.toHaveBeenCalled();
      expect(realtime.emitIssueCreated).not.toHaveBeenCalled();
      expect(realtime.emitIssueUpdated).not.toHaveBeenCalled();
      expect(hidden.title).toBe('Hidden issue');
      expect(prisma.webhookEvent.create).toHaveBeenCalledTimes(1);
    });

    it('recognizes an unbound deleted local issue by its stable sync marker', async () => {
      await prisma.issue.create({
        data: {
          id: '10000000-0000-4000-8000-000000000061',
          repoId: '10000000-0000-4000-8000-000000000100',
          number: null,
          githubId: null,
          deletedAt: new Date(),
        },
      });
      prisma.issue.create.mockClear();
      const res = await post('issues', {
        action: 'opened',
        repository: { id: 100 },
        issue: githubIssue({
          id: 6100,
          number: 61,
          body: '<!-- kanbangit-sync:10000000-0000-4000-8000-000000000061 -->',
        }),
      });
      expect(res.status).toBe(200);
      expect(prisma.issue.update).not.toHaveBeenCalled();
      expect(prisma.issue.create).not.toHaveBeenCalled();
      expect(realtime.emitIssueCreated).not.toHaveBeenCalled();
    });
  });
});
