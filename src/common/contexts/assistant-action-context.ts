import { AsyncLocalStorage } from 'node:async_hooks';

/** Binds the confirmed action receipt to the same transaction as its issue mutation. */
export const assistantActionContext = new AsyncLocalStorage<{
  id: string;
  userId: string;
  projectId: string;
  issueId?: string;
  expectedUpdatedAt?: string;
}>();
