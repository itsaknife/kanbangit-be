import { IssueState } from '../../generated/prisma/client.js';
import type { IssueStatus } from '../../generated/prisma/client.js';

export type IssueLabelData = {
  name: string;
  color: string;
};

export type IssueUserData = {
  login: string;
  avatarUrl: string;
};

export interface IssueFields {
  githubId: bigint;
  number: number;
  title: string;
  body: string | null;
  state: IssueState;
  status: IssueStatus;
  labels: IssueLabelData[];
  assignees: IssueUserData[];
  authorLogin: string | null;
  authorAvatar: string | null;
  htmlUrl: string;
  githubCreatedAt: Date;
  githubUpdatedAt: Date;
  closedAt: Date | null;
}
