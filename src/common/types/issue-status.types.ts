import { IssueStatus } from '../../generated/prisma/client.js';

export interface StatusSnapshot {
  status: IssueStatus;
  statusHistory: { fromStatus: IssueStatus | null; toStatus: IssueStatus; createdAt: Date }[];
}
