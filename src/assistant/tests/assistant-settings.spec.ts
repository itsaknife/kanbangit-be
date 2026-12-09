import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { validate } from 'class-validator';
import { AssistantSettingsDto } from '../dto/assistant-settings.dto.js';
import { AssistantService } from '../services/assistant.service.js';
function fixture(enabled = true, owner = true) {
  const project = { aiAssistantEnabled: enabled };
  const tx = { repository: { update: vi.fn() }, $executeRaw: vi.fn(async () => 1) };
  const access = {
    requireMember: vi.fn(async () => ({
      connected: project,
      member: { role: owner ? 'OWNER' : 'MEMBER' },
    })),
    ownerTransaction: vi.fn(async (_u: unknown, _p: string, fn: (tx: unknown) => unknown) => {
      if (!owner) throw new Error('Owner only');
      return fn(tx);
    }),
  };
  const gemini = {
    assertProjectAllowed: vi.fn(),
    generateJson: vi.fn(async () => ({ intent: 'DENY' })),
    assistant: vi.fn(),
  };
  const db = { $executeRaw: vi.fn(async () => 1) };
  const history = {
    replay: vi.fn(async () => undefined),
    begin: vi.fn(async () => ({ id: 'c', contents: [], replay: undefined })),
    finish: vi.fn(),
    discard: vi.fn(),
    assertRequest: vi.fn(),
  };
  const service = new AssistantService(
    access as never,
    gemini as never,
    {} as never,
    {} as never,
    db as never,
    history as never,
  );
  return { service, project, tx, access, gemini, history, db };
}
describe('Assistant project switch and admission', () => {
  it('accepts only a boolean switch', async () => {
    for (const enabled of ['false', 1, null, undefined])
      expect(
        (await validate(Object.assign(new AssistantSettingsDto(), { enabled }))).length,
      ).toBeGreaterThan(0);
    expect(
      await validate(Object.assign(new AssistantSettingsDto(), { enabled: false })),
    ).toHaveLength(0);
  });
  it('Owner can disable and expire prepared actions; Member cannot change the setting', async () => {
    const f = fixture();
    await f.service.setEnabled({ id: 'u' } as never, 'p', false);
    expect(f.tx.repository.update).toHaveBeenCalledWith({
      where: { id: 'p' },
      data: { aiAssistantEnabled: false },
    });
    expect(f.tx.$executeRaw).toHaveBeenCalled();
    const m = fixture(true, false);
    await expect(m.service.setEnabled({ id: 'm' } as never, 'p', false)).rejects.toThrow(
      'Owner only',
    );
    expect(m.tx.repository.update).not.toHaveBeenCalled();
  });
  it('disabled projects expose no tools and reject chat/confirm before writing history or invoking AI', async () => {
    const f = fixture(false);
    expect(await f.service.capabilities({ id: 'u' } as never, 'p')).toMatchObject({
      enabled: false,
      tools: [],
    });
    await expect(f.service.chat({ id: 'u' } as never, 'p', 'hi', 'en')).rejects.toThrow('disabled');
    await expect(f.service.confirm({ id: 'u' } as never, 'p', 'action')).rejects.toThrow(
      'disabled',
    );
    expect(f.history.begin).not.toHaveBeenCalled();
    expect(f.gemini.generateJson).not.toHaveBeenCalled();
  });
  it('rate limits before history writes and allows completed request replay', async () => {
    const f = fixture(),
      u = { id: 'u' } as never;
    for (let i = 0; i < 6; i++) await f.service.chat(u, 'p', 'hello', 'en');
    await expect(f.service.chat(u, 'p', 'hello', 'en')).rejects.toThrow('limit');
    expect(f.history.begin).toHaveBeenCalledTimes(6);
    f.history.replay.mockResolvedValueOnce({
      sessionId: 'c',
      text: 'already done',
      action: undefined,
    } as never);
    vi.spyOn(f.service, 'recover').mockResolvedValueOnce({
      state: 'COMPLETE',
      reply: { sessionId: 'c', text: 'already done' },
    });
    expect(await f.service.chat(u, 'p', 'hello', 'en', undefined, 'old')).toMatchObject({
      text: 'already done',
    });
    expect(f.history.begin).toHaveBeenCalledTimes(6);
  });
});
