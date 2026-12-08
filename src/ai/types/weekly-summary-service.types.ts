import type { Issue } from '../../generated/prisma/client.js';

export interface WeeklySummaryDto {
  id: string;
  from: string;
  to: string;
  weekStart: string;
  weekEnd: string;
  content: string;
  createdAt: string;
}

export type SummaryIssue = Pick<Issue, 'issueCode' | 'title'> & {
  assignee: {
    login: string;
    user: { displayName: string | null; name: string | null } | null;
  } | null;
};
