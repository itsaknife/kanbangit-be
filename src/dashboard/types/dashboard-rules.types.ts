import type { IssueStatus } from '../../generated/prisma/client.js';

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
