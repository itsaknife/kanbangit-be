import { IssueState, IssueStatus } from '../../generated/prisma/client.js';

/** GitHub state initializes imported issues; labels never determine local progress. */
export function deriveStatus(state: IssueState, _labels: string[]): IssueStatus {
  return state === IssueState.closed ? IssueStatus.closed : IssueStatus.todo;
}

export interface StatusSnapshot {
  status: IssueStatus;
  statusHistory: { fromStatus: IssueStatus | null; toStatus: IssueStatus; createdAt: Date }[];
}

/** History must be ordered by createdAt, id. Missing legacy history remains unknown. */
export function issueStatusAt(
  issue: StatusSnapshot,
  cutoff: number,
  now: number,
): IssueStatus | undefined {
  if (cutoff >= now + 1) return issue.status;
  let status = issue.statusHistory[0]?.fromStatus ?? undefined;
  for (const history of issue.statusHistory) {
    if (+history.createdAt >= cutoff) break;
    status = history.toStatus;
  }
  return status;
}
