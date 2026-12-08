export interface DuplicateCheckResult {
  skipped?: boolean;
  reason?: 'DISABLED';
  isDuplicate: boolean;
  candidates: Array<{
    issueId: string;
    issueNumber: number | null;
    title: string;
    reason: string;
    similarity: number;
  }>;
}

export interface CandidateRow {
  id: string;
  number: number | null;
  title: string;
  body: string | null;
  similarity: number;
}
