import type { SummaryPeriod } from '../types/summary-rules.types.js';
import { BadRequestException } from '@nestjs/common';

import { getWeekRange, toLocalDateString } from '../../common/utils/week.js';

import { dateBoundary } from '../../worklogs/utils/worklog.rules.js';
import { DAY } from '../../worklogs/constants/worklog-rules.constants.js';

import { issueStatusAt } from '../../common/utils/issue-status.js';
import type { StatusSnapshot } from '../../common/types/issue-status.types.js';

export function summaryRange(input: SummaryPeriod, offset: number, now = Date.now()) {
  let from: string, to: string;
  if (input.from !== undefined || input.to !== undefined) {
    if (!input.from || !input.to || input.weekStart !== undefined || input.weekEnd !== undefined)
      throw new BadRequestException('Cần from và to; không kết hợp với weekStart/weekEnd');
    from = input.from;
    to = input.to;
  } else {
    if (input.weekStart) dateBoundary(input.weekStart);
    const week = getWeekRange(input.weekStart, offset, new Date(now));
    if (input.weekEnd !== undefined && input.weekEnd !== week.weekEnd)
      throw new BadRequestException('weekEnd phải là ngày cuối tuần tương ứng');
    from = week.weekStart;
    to = week.weekEnd;
  }
  // Validate calendar dates with the shared validator, then apply configured Project timezone.
  dateBoundary(from);
  dateBoundary(to);
  const startUtc = Date.parse(from + 'T00:00:00Z') - offset * 60000;
  const endUtc = Date.parse(to + 'T00:00:00Z') - offset * 60000 + DAY;
  if (endUtc <= startUtc || endUtc - startUtc > 366 * DAY)
    throw new BadRequestException('Khoảng báo cáo phải từ 1 đến 366 ngày');
  if (from > toLocalDateString(new Date(now), offset))
    throw new BadRequestException('Ngày bắt đầu báo cáo không được ở tương lai');
  return { from, to, startUtc, cutoff: Math.min(endUtc, now + 1), now };
}

export function summaryFacts<T extends StatusSnapshot & { createdAt: Date }>(
  issues: T[],
  range: ReturnType<typeof summaryRange>,
) {
  const existing = issues.filter((i) => +i.createdAt < range.cutoff);
  const inRange = (date: Date) => +date >= range.startUtc && +date < range.cutoff;
  const completed = existing.filter((i) =>
    i.statusHistory.some(
      (h) => inRange(h.createdAt) && (h.toStatus === 'done' || h.toStatus === 'closed'),
    ),
  );
  const reopened = existing.filter((i) =>
    i.statusHistory.some((h) => inRange(h.createdAt) && h.toStatus === 'reopen'),
  );
  const states = existing.map((issue) => ({
    issue,
    status: issueStatusAt(issue, range.cutoff, range.now),
  }));
  return {
    total: existing.length,
    created: existing.filter((i) => inRange(i.createdAt)),
    completed,
    reopened,
    inProgress: states.filter((i) => i.status === 'in_progress').map((i) => i.issue),
    todo: states.filter((i) => i.status === 'todo').length,
    completedAtCutoff: states.filter((i) => i.status === 'done' || i.status === 'closed').length,
    unknown: states.filter((i) => i.status === undefined).length,
  };
}
