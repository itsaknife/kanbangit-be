import { describe, it, expect, vi } from 'vitest';
import { AssistantService } from '../services/assistant.service.js';
import type { RecoveryRow } from '../types/assistant-recovery.types.js';
function fixture(patch: Partial<RecoveryRow> = {}) {
  const row: RecoveryRow = {
    state: 'COMPLETE',
    requestExpiresAt: new Date(Date.now() + 60000),
    conversationId: 'c',
    conversationExpiresAt: new Date(Date.now() + 60000),
    text: 'Review changes',
    userText: 'create task',
    actionId: 'a',
    actionState: 'PENDING',
    actionExpiresAt: new Date(Date.now() + 60000),
    payload: { title: 'Task', trackerId: 't', status: 'todo', priority: 'normal' },
    tool: 'create_issue',
    contentClearedAt: null,
    ...patch,
  };
  const access = {
    requireMember: vi.fn(async () => ({ connected: { aiAssistantEnabled: true } })),
  };
  const db = {
    $queryRaw: vi.fn(async () => [row]),
    $executeRaw: vi.fn(),
    tracker: { findFirst: vi.fn(async () => ({ name: 'Task' })) },
  };
  const issues = {
    get: vi.fn(async () => ({ title: 'Before', updatedAt: '2026-12-09T00:00:00.000Z' })),
    create: vi.fn(),
  };
  const gemini = { assistant: vi.fn() };
  const service = new AssistantService(
    access as never,
    gemini as never,
    issues as never,
    {} as never,
    db as never,
  );
  return { row, access, db, issues, gemini, service };
}
describe('Assistant request recovery', () => {
  it('POST replay restores a pending action without admission, a new action or provider call', async () => {
    const f = fixture();
    const history = {
      replay: vi.fn(async () => ({ sessionId: 'c', text: 'Review changes', action: undefined })),
      begin: vi.fn(),
    };
    const s = new AssistantService(
      f.access as never,
      f.gemini as never,
      f.issues as never,
      {} as never,
      f.db as never,
      history as never,
    );
    const reply = await s.chat({ id: 'u' } as never, 'p', 'create task', 'en', 'c', 'r');
    expect(reply.action?.id).toBe('a');
    expect(history.begin).not.toHaveBeenCalled();
    expect(f.gemini.assistant).not.toHaveBeenCalled();
    expect(f.db.$executeRaw).not.toHaveBeenCalled();
  });
  it('restores the same normalized pending action without provider calls or writes', async () => {
    const f = fixture();
    const result = await f.service.recover({ id: 'u' } as never, 'p', 'r');
    expect(result.state).toBe('COMPLETE');
    expect(result.reply?.action?.id).toBe('a');
    expect(result.reply?.action?.preview).toContainEqual({ field: 'priority', value: 'normal' });
    expect(f.db.$executeRaw).not.toHaveBeenCalled();
    expect(f.gemini.assistant).not.toHaveBeenCalled();
    expect(f.issues.create).not.toHaveBeenCalled();
    expect(f.db.$queryRaw.mock.calls[0].slice(1)).toEqual(['r', 'u', 'p']);
  });
  it('requires active membership', async () => {
    const f = fixture();
    f.access.requireMember.mockRejectedValueOnce(new Error('Forbidden'));
    await expect(f.service.recover({ id: 'u' } as never, 'p', 'r')).rejects.toThrow();
    expect(f.db.$queryRaw).not.toHaveBeenCalled();
  });
  for (const [patch, state] of [
    [{ state: 'PENDING' }, 'PROCESSING'],
    [{ state: 'FAILED' }, 'FAILED'],
    [{ state: 'CANCELED' }, 'CANCELED'],
    [{ requestExpiresAt: new Date(0) }, 'EXPIRED'],
    [{ conversationId: null }, 'UNAVAILABLE'],
    [{ conversationExpiresAt: new Date(0) }, 'UNAVAILABLE'],
    [{ text: null }, 'UNAVAILABLE'],
    [{ actionState: 'SUCCEEDED' }, 'SUCCEEDED'],
    [{ actionState: 'RUNNING' }, 'PROCESSING'],
    [{ actionState: 'CANCELED' }, 'CANCELED'],
    [{ contentClearedAt: new Date() }, 'EXPIRED'],
    [{ actionExpiresAt: new Date(0) }, 'EXPIRED'],
    [{ actionState: 'EXPIRED' }, 'EXPIRED'],
  ] as [Partial<RecoveryRow>, string][])
    it(`does not restore a preview for ${JSON.stringify(patch)}`, async () => {
      const f = fixture(patch);
      expect(await f.service.recover({ id: 'u' } as never, 'p', 'r')).toEqual({ state });
    });
  it('returns no existence information for missing/out-of-scope receipts', async () => {
    const f = fixture();
    f.db.$queryRaw.mockResolvedValueOnce([]);
    expect(await f.service.recover({ id: 'u' } as never, 'p', 'r')).toEqual({ state: 'NOT_FOUND' });
  });
  it('blocks preview recovery when the project switch is off', async () => {
    const f = fixture();
    f.access.requireMember.mockResolvedValueOnce({ connected: { aiAssistantEnabled: false } });
    expect(await f.service.recover({ id: 'u' } as never, 'p', 'r')).toEqual({ state: 'DISABLED' });
  });
  it('returns read-only responses without restoring a confirmation', async () => {
    const f = fixture({ actionId: null, tool: null, payload: null });
    const r = await f.service.recover({ id: 'u' } as never, 'p', 'r');
    expect(r.reply?.text).toBe('Review changes');
    expect(r.reply?.action).toBeUndefined();
  });
  it('rejects a stale update snapshot instead of rewriting it during recovery', async () => {
    const f = fixture({
      tool: 'update_issue',
      payload: { title: 'New', issueId: 'i', _expectedUpdatedAt: 'old' },
    });
    expect(await f.service.recover({ id: 'u' } as never, 'p', 'r')).toEqual({ state: 'STALE' });
  });
  it('reconstructs update before/after only when the original snapshot still matches', async () => {
    const f = fixture({
      tool: 'update_issue',
      payload: { title: 'New', issueId: 'i', _expectedUpdatedAt: '2026-12-09T00:00:00.000Z' },
    });
    const r = await f.service.recover({ id: 'u' } as never, 'p', 'r');
    expect(r.reply?.action?.preview).toEqual([{ field: 'title', value: 'New', before: 'Before' }]);
  });
});
