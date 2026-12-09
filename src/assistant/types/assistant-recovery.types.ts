import type { Action } from './assistant-service.types.js';
export type RecoveryState =
  | 'NOT_FOUND'
  | 'PROCESSING'
  | 'FAILED'
  | 'CANCELED'
  | 'EXPIRED'
  | 'UNAVAILABLE'
  | 'DISABLED'
  | 'STALE'
  | 'SUCCEEDED'
  | 'COMPLETE';
export interface RecoveryRow {
  state: string;
  requestExpiresAt: Date;
  conversationId: string | null;
  conversationExpiresAt: Date | null;
  text: string | null;
  userText: string | null;
  actionId: string | null;
  actionState: string | null;
  actionExpiresAt: Date | null;
  payload: Record<string, unknown> | null;
  tool: string | null;
  contentClearedAt: Date | null;
}
export interface RecoveryReply {
  state: RecoveryState;
  userText?: string;
  reply?: {
    sessionId: string;
    text: string;
    action?: Pick<Action, 'id' | 'tool' | 'payload'> & {
      before: unknown;
      preview: { field: string; value: unknown; before?: unknown }[];
    };
  };
}
