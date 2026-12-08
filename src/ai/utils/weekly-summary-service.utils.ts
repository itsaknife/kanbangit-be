import { MAX_LISTED_ISSUES } from '../constants/weekly-summary-service.constants.js';
import type { WeeklySummaryDto } from '../types/weekly-summary-service.types.js';
import type { SummaryIssue } from '../types/weekly-summary-service.types.js';

import type { WeeklySummary } from '../../generated/prisma/client.js';

export function assigneeNames(issue: SummaryIssue): string {
  return (
    issue.assignee?.user?.displayName ||
    issue.assignee?.user?.name ||
    issue.assignee?.login ||
    'chưa giao cho ai'
  );
}

export function describe(issues: SummaryIssue[]) {
  return {
    omitted: Math.max(0, issues.length - MAX_LISTED_ISSUES),
    items: issues.slice(0, MAX_LISTED_ISSUES).map((issue) => ({
      code: issue.issueCode,
      title: issue.title.slice(0, 500),
      currentAssignee: assigneeNames(issue).slice(0, 200),
    })),
  };
}

export function toDto(summary: WeeklySummary): WeeklySummaryDto {
  return {
    id: summary.id,
    from: summary.weekStart,
    to: summary.weekEnd,
    weekStart: summary.weekStart,
    weekEnd: summary.weekEnd,
    content: summary.content,
    createdAt: summary.createdAt.toISOString(),
  };
}
