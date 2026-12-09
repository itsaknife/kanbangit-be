import type { IssueStatus } from '../../generated/prisma/client.js';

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

export const PROGRESS = new Set<IssueStatus>(['done', 'closed']);

export const COMPLETED = new Set<IssueStatus>(['done', 'verified', 'closed', 'rejected']);

export const OPEN = new Set<IssueStatus>(['todo', 'in_progress', 'reopen', 'paused']);
