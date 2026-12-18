import { ForbiddenException, Injectable } from '@nestjs/common';

import { AccessService } from '../../access/services/access.service.js';

import type { User } from '../../generated/prisma/client.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { allocateDays, timeRange } from '../../worklogs/utils/worklog.rules.js';

import { DashboardQuery } from '../dto/dashboard-query.dto.js';

import { analytics, progressSeries, progressTotals } from '../utils/dashboard.rules.js';

@Injectable()
export class DashboardService {
  constructor(
    private readonly access: AccessService,
    private readonly prisma: PrismaService,
  ) {}
  async getStats(
    user: User,
    repoId: string,
    query: DashboardQuery = {},
    mode?: 'owner' | 'member',
  ) {
    const { member } = await this.access.requireMember(user, repoId);
    if (mode === 'owner' && member.role !== 'OWNER')
      throw new ForbiddenException('Chỉ Owner được xem Dashboard toàn Project');
    const owner = mode !== 'member' && member.role === 'OWNER';
    const range = timeRange(query.period ?? 'all', query.from, query.to);
    timeRange(query.progressPeriod ?? 'month', query.progressFrom, query.progressTo);
    return this.prisma.$transaction(
      async (tx) => {
        const issues = await tx.issue.findMany({
          where: { repoId, deletedAt: null, ...(!owner ? { assigneeId: member.id } : {}) },
          select: {
            id: true,
            issueCode: true,
            title: true,
            status: true,
            assigneeId: true,
            trackerId: true,
            endDate: true,
            createdAt: true,
            statusHistory: {
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: { fromStatus: true, toStatus: true, createdAt: true },
            },
          },
        });
        const worklogs = await tx.worklog.findMany({
          where: {
            issue: { repoId },
            ...(!owner ? { memberId: member.id } : {}),
            ...(range.from ? { endAt: { gt: range.from } } : {}),
            ...(range.to ? { startAt: { lt: range.to } } : {}),
          },
          select: { startAt: true, endAt: true },
        });
        const daily = new Map<string, number>();
        for (const log of worklogs)
          for (const day of allocateDays(log.startAt, log.endAt, range.from, range.to))
            daily.set(day.date, (daily.get(day.date) ?? 0) + day.durationMinutes);
        const now = Date.now();
        const metrics = analytics(issues, now);
        // Members may read Project progress aggregates without loading other users' issue details.
        const projectIssues = owner
          ? issues
          : await tx.issue.findMany({
              where: { repoId, deletedAt: null },
              select: {
                status: true,
                createdAt: true,
                statusHistory: {
                  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                  select: { fromStatus: true, toStatus: true, createdAt: true },
                },
              },
            });
        const progress = (rows: typeof projectIssues) => {
          const series = progressSeries(rows, query, now);
          return {
            ...progressTotals(rows),
            series,
            historyIncomplete: series.some((point) => point.unknown > 0),
          };
        };
        const base = {
          timezone: 'Asia/Ho_Chi_Minh',
          progress: progress(projectIssues),
          personalProgress: progress(issues.filter((issue) => issue.assigneeId === member.id)),
          time: {
            totalMinutes: [...daily.values()].reduce((sum, value) => sum + value, 0),
            daily: [...daily]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([date, minutes]) => ({ date, minutes })),
          },
          deadlines: metrics.deadlines,
        };
        if (!owner)
          return {
            ...base,
            role: 'MEMBER' as const,
            myIssues: issues.map(({ statusHistory: _history, ...issue }) => issue),
            statuses: metrics.statuses,
          };
        const members = await tx.repositoryMember.findMany({
          where: { repositoryId: repoId },
          select: {
            id: true,
            login: true,
            isActive: true,
            user: { select: { displayName: true, name: true } },
          },
        });
        const workloadRow = (id: string | null, name: string, isActive: boolean) => {
          const assigned = issues.filter((issue) => issue.assigneeId === id);
          return {
            id,
            name,
            isActive,
            total: assigned.length,
            statuses: analytics(assigned).statuses,
          };
        };
        const trackers = await tx.tracker.findMany({
          where: { repositoryId: repoId },
          select: { id: true, name: true, color: true },
        });
        return {
          ...base,
          role: 'OWNER' as const,
          workload: members
            .map((m) =>
              workloadRow(m.id, m.user?.displayName || m.user?.name || m.login, m.isActive),
            )
            .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)),
          unassigned: workloadRow(null, 'Unassigned', true),
          trackers: {
            counters: metrics.counters,
            statuses: [...metrics.statuses].sort((a, b) => b.count - a.count),
            byTracker: trackers
              .map((tracker) => {
                const count = issues.filter((i) => i.trackerId === tracker.id).length;
                return {
                  ...tracker,
                  count,
                  percentage: issues.length ? (count / issues.length) * 100 : 0,
                };
              })
              .sort((a, b) => b.count - a.count),
          },
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async getLoggedTimeByMember(user: User, repoId: string, query: DashboardQuery = {}) {
    const { member } = await this.access.requireMember(user, repoId);
    if (member.role !== 'OWNER')
      throw new ForbiddenException('Chỉ Owner được xem Logged Time của toàn bộ Member');

    const range = timeRange(query.period ?? 'all', query.from, query.to);
    return this.prisma.$transaction(
      async (tx) => {
        const [members, worklogs] = await Promise.all([
          tx.repositoryMember.findMany({
            where: { repositoryId: repoId },
            select: {
              id: true,
              login: true,
              isActive: true,
              user: { select: { displayName: true, name: true } },
            },
          }),
          tx.worklog.findMany({
            where: {
              // Match Time: historical worklogs remain visible after issue deletion.
              issue: { repoId },
              ...(range.from ? { endAt: { gt: range.from } } : {}),
              ...(range.to ? { startAt: { lt: range.to } } : {}),
            },
            select: { memberId: true, startAt: true, endAt: true },
          }),
        ]);

        const totals = new Map<string, number>();
        for (const worklog of worklogs) {
          const minutes = allocateDays(worklog.startAt, worklog.endAt, range.from, range.to).reduce(
            (sum, day) => sum + day.durationMinutes,
            0,
          );
          totals.set(worklog.memberId, (totals.get(worklog.memberId) ?? 0) + minutes);
        }

        return {
          timezone: 'Asia/Ho_Chi_Minh',
          range: { from: range.from ?? null, to: range.to ?? null },
          members: members
            .map((row) => ({
              id: row.id,
              name: row.user?.displayName || row.user?.name || row.login,
              isActive: row.isActive,
              totalMinutes: totals.get(row.id) ?? 0,
            }))
            .sort((a, b) => b.totalMinutes - a.totalMinutes || a.name.localeCompare(b.name)),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}
