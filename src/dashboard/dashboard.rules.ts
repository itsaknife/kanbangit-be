import { BadRequestException } from '@nestjs/common';
import type { IssueStatus } from '../generated/prisma/client.js';
import { DAY, VIETNAM_OFFSET, timeRange } from '../worklogs/worklog.rules.js';
import type { DashboardQuery } from './dto/dashboard-query.dto.js';
import { issueStatusAt } from '../common/utils/issue-status.js';
export const STATUSES: IssueStatus[] = [
  'todo',
  'in_progress',
  'done',
  'verified',
  'closed',
  'reopen',
  'rejected',
  'paused',
  'canceled',
];
const PROGRESS = new Set<IssueStatus>(['done', 'closed']);
const COMPLETED = new Set<IssueStatus>(['done', 'verified', 'closed', 'rejected']);
const OPEN = new Set<IssueStatus>(['todo', 'in_progress', 'reopen', 'paused']);
export interface AnalyticsIssue {
  id: string;
  issueCode: string;
  title: string;
  status: IssueStatus;
  assigneeId: string | null;
  trackerId: string;
  endDate: Date | null;
  createdAt: Date;
  statusHistory: { fromStatus: IssueStatus | null; toStatus: IssueStatus; createdAt: Date }[];
}
export function analytics(issues: AnalyticsIssue[], now = Date.now()) {
  const today = new Date(now + VIETNAM_OFFSET).toISOString().slice(0, 10);
  const last = new Date(Date.parse(today) + 7 * DAY).toISOString().slice(0, 10);
  const dated = issues
    .flatMap((i) =>
      i.endDate
        ? [
            {
              id: i.id,
              issueCode: i.issueCode,
              title: i.title,
              status: i.status,
              endDate: i.endDate.toISOString().slice(0, 10),
            },
          ]
        : [],
    )
    .sort((a, b) => a.endDate.localeCompare(b.endDate) || a.issueCode.localeCompare(b.issueCode));
  return {
    progressCompleted: issues.filter((i) => PROGRESS.has(i.status)).length,
    counters: {
      total: issues.length,
      open: issues.filter((i) => OPEN.has(i.status)).length,
      completed: issues.filter((i) => COMPLETED.has(i.status)).length,
      unassigned: issues.filter((i) => !i.assigneeId).length,
      canceled: issues.filter((i) => i.status === 'canceled').length,
    },
    statuses: STATUSES.map((status) => {
      const count = issues.filter((i) => i.status === status).length;
      return { status, count, percentage: issues.length ? (count / issues.length) * 100 : 0 };
    }),
    deadlines: {
      upcoming: dated.filter((i) => i.endDate >= today && i.endDate <= last),
      overdue: dated.filter(
        (i) => i.endDate < today && !COMPLETED.has(i.status) && i.status !== 'canceled',
      ),
    },
  };
}
export function progressTotals(issues: Pick<AnalyticsIssue, 'status'>[]) {
  const completed = issues.filter((issue) => PROGRESS.has(issue.status)).length;
  return {
    total: issues.length,
    completed,
    percentage: issues.length ? (completed / issues.length) * 100 : 0,
  };
}

export function progressSeries(
  issues: Pick<AnalyticsIssue, 'createdAt' | 'status' | 'statusHistory'>[],
  query: DashboardQuery,
  now = Date.now(),
) {
  const range = timeRange(
    query.progressPeriod ?? 'month',
    query.progressFrom,
    query.progressTo,
    now,
  );
  const from = range.from
    ? +range.from
    : issues.reduce((min, i) => Math.min(min, +i.createdAt), now);
  const to = Math.min(range.to ? +range.to : now + 1, now + 1);
  const result: {
    date: string;
    total: number;
    completed: number | null;
    percentage: number | null;
    unknown: number;
  }[] = [];
  let start = Math.floor((from + VIETNAM_OFFSET) / DAY) * DAY - VIETNAM_OFFSET;
  while (start < to) {
    if (result.length >= 1000)
      throw new BadRequestException(
        'Khoảng tiến độ quá dài; hãy chọn nhóm theo tuần/tháng hoặc khoảng ngày ngắn hơn',
      );
    const local = new Date(start + VIETNAM_OFFSET);
    const next =
      query.groupBy === 'month'
        ? Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - VIETNAM_OFFSET
        : start + (query.groupBy === 'week' ? (8 - local.getUTCDay()) % 7 || 7 : 1) * DAY;
    const cutoff = Math.min(next, to);
    let total = 0,
      completed = 0,
      unknown = 0;
    for (const issue of issues) {
      if (+issue.createdAt >= cutoff) continue;
      total++;
      const status = issueStatusAt(issue, cutoff, now);
      if (!status) unknown++;
      else if (PROGRESS.has(status)) completed++;
    }
    result.push({
      date: new Date(cutoff - 1 + VIETNAM_OFFSET).toISOString().slice(0, 10),
      total,
      completed: unknown ? null : completed,
      percentage: unknown ? null : total ? (completed / total) * 100 : 0,
      unknown,
    });
    start = next;
  }
  return result;
}
