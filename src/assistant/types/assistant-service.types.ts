import type { Content } from '@google/genai';

export interface Session {
  userId: string;
  projectId: string;
  expires: number;
  busy: boolean;
  contents: Content[];
}

export interface Action {
  id: string;
  tool: string;
  payload: Record<string, unknown>;
  state: string;
  result: unknown;
  contentClearedAt?: Date | null;
  expiresAt: Date;
}
