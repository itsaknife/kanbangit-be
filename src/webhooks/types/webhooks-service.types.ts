import type { GithubIssue } from '../../github/types/github.types.js';

export interface IssuesEventPayload {
  action: string;
  issue: GithubIssue;
  repository: { id: number };
  sender?: { id?: number };
}
