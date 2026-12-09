import { describe, it, expect, vi } from 'vitest';

import { AssistantHistoryService } from '../services/assistant-history.service.js';

const user = { id: 'user-a' };

function fixture(options: { previous?: unknown[]; owned?: unknown[]; replies?: unknown[] } = {}) {
  const access = { requireMember: vi.fn(async () => ({})) };
  const db = {
    $queryRaw: vi.fn(async (parts: TemplateStringsArray, ..._values: unknown[]) => {
      const sql = parts.join('?');
      if (sql.includes('WHERE m."requestId"')) return options.previous ?? [];
      if (sql.includes('SELECT "busyUntil"')) return options.owned ?? [{ busyUntil: null }];
      if (sql.includes("role='assistant'")) return options.replies ?? [];
      return [];
    }),
    $executeRaw: vi.fn(async (..._args: unknown[]) => 1),
    $transaction: vi.fn(),
  };
  db.$transaction.mockImplementation(async (fn) => fn(db));
  return { db, access, service: new AssistantHistoryService(db as never, access as never) };
}

describe('Private persistent chat history', () => {
  it('requires membership even for listing history', async () => {
    const f = fixture();
    f.access.requireMember.mockRejectedValueOnce(new Error('Forbidden'));
    await expect(f.service.list(user as never, 'p')).rejects.toThrow();
    expect(f.db.$queryRaw).not.toHaveBeenCalled();
  });
  it('does not expose another users conversation to an Owner', async () => {
    const f = fixture();
    await expect(f.service.messages(user as never, 'p', 'someone-elses-chat')).rejects.toThrow(
      'Conversation not found',
    );
    expect(f.db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(f.db.$queryRaw.mock.calls[0].slice(1)).toEqual(['someone-elses-chat', 'user-a', 'p']);
  });
  it('replays completed requests as text without executable action', async () => {
    const f = fixture({
      previous: [{ projectId: 'p', conversationId: 'c', text: 'hello', state: 'COMPLETE' }],
      replies: [{ text: 'Saved preview' }],
    });
    const r = await f.service.begin(user as never, 'p', 'hello', 'request');
    expect(r.replay).toEqual({ sessionId: 'c', text: 'Saved preview', action: undefined });
    expect(
      f.db.$executeRaw.mock.calls.some((call) =>
        String(call[0]).includes('INSERT INTO "AssistantMessage"'),
      ),
    ).toBe(false);
  });
  it('rejects same request id with changed payload', async () => {
    const f = fixture({
      previous: [{ projectId: 'p', conversationId: 'c', text: 'original', state: 'COMPLETE' }],
    });
    await expect(f.service.begin(user as never, 'p', 'changed', 'request')).rejects.toThrow(
      'Request ID reused',
    );
  });
  it('rejects duplicate request in progress or with uncertain result', async () => {
    const f = fixture({
      previous: [{ projectId: 'p', conversationId: 'c', text: 'hello', state: 'PENDING' }],
    });
    await expect(f.service.begin(user as never, 'p', 'hello', 'request')).rejects.toThrow(
      'Request already submitted',
    );
  });
  it('serializes overlapping messages in the same conversation', async () => {
    const f = fixture({ owned: [{ busyUntil: new Date(Date.now() + 60000) }] });
    await expect(f.service.begin(user as never, 'p', 'hello', 'request', 'c')).rejects.toThrow(
      'Conversation is processing',
    );
  });
  it('rejects continuation after expiry or owner mismatch', async () => {
    const f = fixture({ owned: [] });
    await expect(f.service.begin(user as never, 'p', 'hello', 'request', 'c')).rejects.toThrow(
      'Conversation not found',
    );
  });
  it('never deletes a conversation without ownership check', async () => {
    const f = fixture();
    await expect(f.service.remove(user as never, 'p', 'other')).rejects.toThrow();
    expect(f.db.$executeRaw).not.toHaveBeenCalled();
  });
});
