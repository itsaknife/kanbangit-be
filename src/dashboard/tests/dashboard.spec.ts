import 'reflect-metadata';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ForbiddenException, ValidationPipe } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';

import { Test } from '@nestjs/testing';

import request from 'supertest';

import { analytics, progressSeries, progressTotals } from '../utils/dashboard.rules.js';
import { STATUSES } from '../constants/dashboard-rules.constants.js';
import type { AnalyticsIssue } from '../types/dashboard-rules.types.js';

import { DashboardService } from '../services/dashboard.service.js';

import { DashboardController } from '../controllers/dashboard.controller.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User } from '../../generated/prisma/client.js';

const now = Date.parse('2026-11-24T05:00:00Z');

function issue(patch: Partial<AnalyticsIssue> = {}): AnalyticsIssue {
  return {
    id: 'issue',
    issueCode: 'TASK-001',
    title: 'User content',
    status: 'todo',
    assigneeId: null,
    trackerId: 'tracker',
    createdAt: new Date('2026-11-01T00:00:00Z'),
    endDate: null,
    statusHistory: [
      {
        fromStatus: null,
        toStatus: patch.status ?? 'todo',
        createdAt: patch.createdAt ?? new Date('2026-11-01T00:00:00Z'),
      },
    ],
    ...patch,
  };
}

describe('M8 Dashboard formulas', () => {
  it('counts assigned-task completion using only Done/Closed, including zero assigned tasks', () => {
    expect(progressTotals(STATUSES.map((status) => ({ status })))).toEqual({
      total: 9,
      completed: 2,
      percentage: 200 / 9,
    });
    expect(progressTotals([])).toEqual({ total: 0, completed: 0, percentage: 0 });
  });
  it('weekly samples end on Sunday in Vietnam, with partial intervals at either edge', () => {
    const result = progressSeries(
      [issue()],
      {
        progressPeriod: 'custom',
        progressFrom: '2026-11-01',
        progressTo: '2026-11-10',
        groupBy: 'week',
      },
      now,
    );
    expect(result.map((p) => p.date)).toEqual(['2026-11-01', '2026-11-08', '2026-11-10']);
  });
  it('shows a gap for missing legacy history instead of inventing historical completion', () => {
    const result = progressSeries(
      [issue({ status: 'done', statusHistory: [] })],
      { progressPeriod: 'custom', progressFrom: '2026-11-23', progressTo: '2026-11-24' },
      now,
    );
    expect(result[0].percentage).toBeNull();
    expect(result[0].unknown).toBe(1);
    expect(result[1].percentage).toBe(100);
  });
  it('uses distinct progress, tracker and deadline completed groups across all nine statuses', () => {
    const data = STATUSES.map((status) => issue({ id: status, status }));
    const result = analytics(data, now);
    expect(result.progressCompleted).toBe(2);
    expect(result.counters).toEqual({
      total: 9,
      open: 4,
      completed: 4,
      canceled: 1,
      unassigned: 9,
    });
    expect(result.statuses).toHaveLength(9);
    expect(result.statuses.every((s) => s.count === 1 && s.percentage === 100 / 9)).toBe(true);
  });
  it('upcoming includes today and +7 but excludes +8 and undated; overdue excludes four completed statuses and canceled', () => {
    const data = [
      issue({ id: 'today', endDate: new Date('2026-11-24') }),
      issue({ id: 'last', endDate: new Date('2026-12-01') }),
      issue({ id: 'after', endDate: new Date('2026-12-02') }),
      issue(),
    ];
    expect(analytics(data, now).deadlines.upcoming.map((i) => i.id)).toEqual(['today', 'last']);
    const overdue = STATUSES.map((status) =>
      issue({ id: status, status, endDate: new Date('2026-11-23') }),
    );
    expect(
      analytics(overdue, now)
        .deadlines.overdue.map((i) => i.status)
        .sort(),
    ).toEqual(['in_progress', 'paused', 'reopen', 'todo']);
  });
  it('uses Vietnam calendar date around UTC midnight and oldest overdue first', () => {
    const data = [
      issue({ id: 'new', endDate: new Date('2026-11-23') }),
      issue({ id: 'old', endDate: new Date('2026-11-01') }),
    ];
    const result = analytics(data, Date.parse('2026-11-23T18:00:00Z'));
    expect(result.deadlines.upcoming).toEqual([]);
    expect(result.deadlines.overdue.map((i) => i.id)).toEqual(['old', 'new']);
  });
  it('replays completion and reopening rather than counting closedAt events forever', () => {
    const data = [
      issue({
        status: 'reopen',
        statusHistory: [
          { fromStatus: null, toStatus: 'todo', createdAt: new Date('2026-11-01') },
          { fromStatus: 'todo', toStatus: 'done', createdAt: new Date('2026-11-21T18:00:00Z') },
          { fromStatus: 'done', toStatus: 'reopen', createdAt: new Date('2026-11-22T18:00:00Z') },
        ],
      }),
    ];
    const series = progressSeries(
      data,
      { progressPeriod: 'custom', progressFrom: '2026-11-21', progressTo: '2026-11-24' },
      now,
    );
    expect(series.map((p) => p.completed)).toEqual([0, 1, 0, 0]);
    expect(series.map((p) => p.total)).toEqual([1, 1, 1, 1]);
  });
  it('counts issue creation in historical denominators and never counts verified as progress completion', () => {
    const data = [
      issue({ status: 'done' }),
      issue({ id: 'second', status: 'verified', createdAt: new Date('2026-11-23T18:00:00Z') }),
    ];
    const series = progressSeries(
      data,
      { progressPeriod: 'custom', progressFrom: '2026-11-23', progressTo: '2026-11-24' },
      now,
    );
    expect(series.map((p) => p.percentage)).toEqual([100, 50]);
  });
  it.each(['week', 'month'] as const)(
    'groups historical samples by %s without counting completion events repeatedly',
    (groupBy) => {
      const series = progressSeries(
        [issue({ status: 'done' })],
        { progressPeriod: 'all', groupBy },
        now,
      );
      expect(series.length).toBeGreaterThan(0);
      expect(series.every((p) => p.completed === 1)).toBe(true);
      expect(series.at(-1)?.date).toBe('2026-11-24');
    },
  );
  it('handles empty projects, invalid civil dates, reversed ranges and future intervals', () => {
    expect(analytics([], now).counters.total).toBe(0);
    expect(
      progressSeries(
        [],
        { progressPeriod: 'custom', progressFrom: '2026-12-01', progressTo: '2026-12-02' },
        now,
      ),
    ).toEqual([]);
    expect(() =>
      progressSeries(
        [],
        { progressPeriod: 'custom', progressFrom: '2026-02-30', progressTo: '2026-03-01' },
        now,
      ),
    ).toThrow();
    expect(() =>
      progressSeries(
        [],
        { progressPeriod: 'custom', progressFrom: '2026-11-24', progressTo: '2026-11-01' },
        now,
      ),
    ).toThrow();
  });
});

function fixture(role: 'OWNER' | 'MEMBER' = 'OWNER') {
  const data = [
    issue({ assigneeId: 'me', status: 'done' }),
    issue({ id: 'child', assigneeId: 'other', status: 'verified' }),
    issue({ id: 'loose' }),
  ];
  const tx = {
    issue: {
      findMany: vi.fn(
        async (q: {
          where: { assigneeId?: string; repoId: string; deletedAt: null };
          select?: Record<string, unknown>;
        }) => data.filter((i) => !q.where.assigneeId || i.assigneeId === q.where.assigneeId),
      ),
    },
    worklog: {
      findMany: vi.fn(async () => [
        {
          memberId: 'me',
          startAt: new Date('2026-11-23T16:30:00Z'),
          endAt: new Date('2026-11-23T17:30:00Z'),
        },
      ]),
    },
    repositoryMember: {
      findMany: vi.fn(async () => [
        { id: 'me', login: 'Owner', user: null, isActive: true },
        { id: 'other', login: 'Member', user: null, isActive: true },
        { id: 'zero', login: 'Zero', user: null, isActive: false },
      ]),
    },
    tracker: {
      findMany: vi.fn(async () => [
        { id: 'tracker', name: 'Task', color: '#123456' },
        { id: 'unused', name: 'Unused', color: '#654321' },
      ]),
    },
  };
  const access = { requireMember: vi.fn(async () => ({ member: { id: 'me', role } })) };
  const prisma = { $transaction: vi.fn(async (fn: (value: typeof tx) => unknown) => fn(tx)) };
  return { service: new DashboardService(access as never, prisma as never), tx, access, data };
}

describe('M8 Dashboard authorization and data scope', () => {
  it('returns Logged Time by every project member, including members with zero minutes', async () => {
    const f = fixture();
    const result = await f.service.getLoggedTimeByMember({} as User, 'project');
    expect(result.members).toEqual([
      { id: 'me', name: 'Owner', isActive: true, totalMinutes: 60 },
      { id: 'other', name: 'Member', isActive: true, totalMinutes: 0 },
      { id: 'zero', name: 'Zero', isActive: false, totalMinutes: 0 },
    ]);
    expect(f.tx.worklog.findMany).toHaveBeenCalledWith({
      where: { issue: { repoId: 'project' } },
      select: { memberId: true, startAt: true, endAt: true },
    });
  });
  it('uses the shared Vietnam time range and clips multi-day worklogs to custom dates', async () => {
    const f = fixture();
    f.tx.worklog.findMany.mockResolvedValueOnce([
      {
        memberId: 'me',
        startAt: new Date('2026-11-23T15:00:00Z'),
        endAt: new Date('2026-11-24T03:00:00Z'),
      },
    ]);
    const result = await f.service.getLoggedTimeByMember({} as User, 'project', {
      period: 'custom',
      from: '2026-11-24',
      to: '2026-11-24',
    });
    expect(result.members[0].totalMinutes).toBe(600);
    expect(f.tx.worklog.findMany).toHaveBeenCalledWith({
      where: {
        issue: { repoId: 'project' },
        endAt: { gt: new Date('2026-11-23T17:00:00.000Z') },
        startAt: { lt: new Date('2026-11-24T17:00:00.000Z') },
      },
      select: { memberId: true, startAt: true, endAt: true },
    });
  });
  it('does not expose all members Logged Time to a Member', async () => {
    const f = fixture('MEMBER');
    await expect(f.service.getLoggedTimeByMember({} as User, 'project')).rejects.toThrow(
      ForbiddenException,
    );
    expect(f.tx.worklog.findMany).not.toHaveBeenCalled();
    expect(f.tx.repositoryMember.findMany).not.toHaveBeenCalled();
  });
  it('progress API applies the documented period/from/to filter to progress rather than time alone', async () => {
    const f = fixture();
    const controller = new DashboardController(f.service);
    const result = await controller.progress({} as User, 'project', {
      period: 'custom',
      from: '2026-11-01',
      to: '2026-11-02',
    });
    expect(result.series.map((p) => p.date)).toEqual(['2026-11-01', '2026-11-02']);
  });
  it('Owner sees every member including zero/inactive, independent sub issues, separate unassigned and configured tracker colors', async () => {
    const f = fixture();
    const result = await f.service.getStats({} as User, 'project');
    expect(result.role).toBe('OWNER');
    if (result.role !== 'OWNER') throw Error('Unexpected role');
    expect(result.workload.map((m) => m.total)).toEqual([1, 1, 0]);
    expect(result.unassigned.total).toBe(1);
    expect(result.trackers.byTracker[0]).toMatchObject({ color: '#123456', count: 3 });
    expect(result.trackers.byTracker[1].count).toBe(0);
    expect(f.tx.issue.findMany.mock.calls[0][0].where).toEqual({
      repoId: 'project',
      deletedAt: null,
    });
  });
  it('Member selects by current assignee, keeps only personal worklogs, and never queries other members/trackers', async () => {
    const f = fixture('MEMBER');
    const result = await f.service.getStats({} as User, 'project');
    expect(result.role).toBe('MEMBER');
    expect(result).not.toHaveProperty('workload');
    expect(result).not.toHaveProperty('trackers');
    expect(result.progress).toMatchObject({ total: 3, completed: 1 });
    expect(result.progress.percentage).toBeCloseTo(100 / 3);
    expect(result.personalProgress).toMatchObject({ total: 1, completed: 1, percentage: 100 });
    const projectRead = f.tx.issue.findMany.mock.calls[1][0];
    expect(projectRead.where).toEqual({ repoId: 'project', deletedAt: null });
    expect(Object.keys(projectRead.select ?? {}).sort()).toEqual([
      'createdAt',
      'status',
      'statusHistory',
    ]);
    expect(f.tx.issue.findMany.mock.calls[0][0].where.assigneeId).toBe('me');
    expect(f.tx.worklog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { issue: { repoId: 'project' }, memberId: 'me' } }),
    );
    expect(f.tx.repositoryMember.findMany).not.toHaveBeenCalled();
    expect(f.tx.tracker.findMany).not.toHaveBeenCalled();
  });
  it.each(['OWNER', 'MEMBER'] as const)(
    'returns Project totals plus current-user totals for %s without changing personal scope',
    async (role) => {
      const f = fixture(role);
      f.data[1].title = 'Other assignee detail';
      const result = await f.service.getStats({} as User, 'project');
      expect(result.progress).toMatchObject({ total: 3, completed: 1 });
      expect(result.personalProgress).toMatchObject({ total: 1, completed: 1, percentage: 100 });
      if (result.role === 'MEMBER') {
        expect(result.myIssues).toHaveLength(1);
        expect(JSON.stringify(result)).not.toContain('Other assignee detail');
        expect(result.statuses.find((row) => row.status === 'done')?.count).toBe(1);
      }
    },
  );
  it('reassignment removes a task from personal totals while preserving Project progress', async () => {
    const f = fixture('MEMBER');
    f.data[0].assigneeId = 'other';
    const result = await f.service.getStats({} as User, 'project');
    expect(result.progress).toMatchObject({ total: 3, completed: 1 });
    expect(result.personalProgress).toMatchObject({ total: 0, completed: 0, percentage: 0 });
    if (result.role === 'MEMBER') expect(result.myIssues).toEqual([]);
  });
  it('keeps historical gaps independent for Project and personal progress under the same filters', async () => {
    const f = fixture('MEMBER');
    f.data[1].statusHistory = [];
    const result = await f.service.getStats({} as User, 'project', {
      progressPeriod: 'custom',
      progressFrom: '2026-11-02',
      progressTo: '2026-11-02',
    });
    expect(result.progress.series[0]).toMatchObject({
      date: '2026-11-02',
      unknown: 1,
      percentage: null,
    });
    expect(result.progress.historyIncomplete).toBe(true);
    expect(result.personalProgress.series[0]).toMatchObject({
      date: '2026-11-02',
      total: 1,
      completed: 1,
      percentage: 100,
    });
    expect(result.personalProgress.historyIncomplete).toBe(false);
  });
  it('clips cross-midnight worklogs to custom Vietnam calendar boundaries and defaults to all time', async () => {
    const f = fixture();
    expect((await f.service.getStats({} as User, 'project')).time.daily).toEqual([
      { date: '2026-11-23', minutes: 30 },
      { date: '2026-11-24', minutes: 30 },
    ]);
    const result = await f.service.getStats({} as User, 'project', {
      period: 'custom',
      from: '2026-11-24',
      to: '2026-11-24',
    });
    expect(result.time.totalMinutes).toBe(30);
    expect(result.time).not.toHaveProperty('estimate');
  });
  it('Owner can select a personal dashboard, Member cannot request Owner mode, nonmembers query no data', async () => {
    const owner = fixture();
    expect((await owner.service.getStats({} as User, 'project', {}, 'member')).role).toBe('MEMBER');
    const member = fixture('MEMBER');
    await expect(member.service.getStats({} as User, 'project', {}, 'owner')).rejects.toThrow(
      ForbiddenException,
    );
    expect(member.tx.issue.findMany).not.toHaveBeenCalled();
    member.access.requireMember.mockRejectedValueOnce(new ForbiddenException());
    await expect(member.service.getStats({} as User, 'other-project')).rejects.toThrow();
    expect(member.tx.issue.findMany).not.toHaveBeenCalled();
  });
});

describe('M8 Dashboard HTTP', () => {
  let app: INestApplication;
  const f = fixture('MEMBER');
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [DashboardController],
      providers: [{ provide: DashboardService, useValue: f.service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: {
          switchToHttp: () => {
            getRequest: () => { headers: Record<string, string>; user?: User };
          };
        }) => {
          const req = context.switchToHttp().getRequest();
          if (!req.headers.authorization) return false;
          req.user = {} as User;
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });
  const url = '/projects/10000000-0000-4000-8000-000000000001/dashboard';
  it.each(['owner', 'workload', 'trackers', 'logged-time-by-member'])(
    'prevents Member access to %s',
    async (endpoint) => {
      await request(app.getHttpServer())
        .get(`${url}/${endpoint}`)
        .set('Authorization', 'test')
        .expect(403);
    },
  );
  it('allows Members to read only aggregate Project progress through canonical and alias endpoints', async () => {
    for (const base of [url, url.replace('/projects/', '/repositories/')]) {
      const result = await request(app.getHttpServer())
        .get(`${base}/progress?period=custom&from=2026-11-01&to=2026-11-02`)
        .set('Authorization', 'test')
        .expect(200);
      expect(Object.keys(result.body).sort()).toEqual([
        'completed',
        'historyIncomplete',
        'percentage',
        'series',
        'total',
      ]);
      expect(result.body).toMatchObject({ total: 3, completed: 1 });
      expect(result.body.series.map((point: { date: string }) => point.date)).toEqual([
        '2026-11-01',
        '2026-11-02',
      ]);
      await request(app.getHttpServer()).get(`${base}/progress`).expect(403);
    }
  });
  it.each(['', '/member', '/time-tracking', '/deadlines'])(
    'serves role scoped data for %s',
    async (endpoint) => {
      await request(app.getHttpServer())
        .get(url + endpoint)
        .set('Authorization', 'test')
        .expect(200);
    },
  );
  it.each([
    'period=bad',
    'period=custom',
    'period=custom&from=2026-02-30&to=2026-03-01',
    'groupBy=bad',
    'progressPeriod=custom',
    'from=bad',
  ])('validates query: %s', async (query) => {
    await request(app.getHttpServer())
      .get(`${url}?${query}`)
      .set('Authorization', 'test')
      .expect(400);
  });
  it('requires authentication and a UUID Project ID', async () => {
    await request(app.getHttpServer()).get(url).expect(403);
    await request(app.getHttpServer())
      .get('/projects/not-a-uuid/dashboard')
      .set('Authorization', 'test')
      .expect(400);
  });
});
