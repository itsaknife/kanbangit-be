import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { validate } from 'class-validator';
import { DeleteHistoryDto, HistorySettingsDto } from '../dto/history-settings.dto.js';
import { AssistantHistoryService } from '../services/assistant-history.service.js';

describe('Assistant personal history settings', () => {
  it('accepts only numeric 7, 14 or 30 days', async () => {
    for (const retentionDays of [7, 14, 30])
      expect(
        await validate(Object.assign(new HistorySettingsDto(), { retentionDays })),
      ).toHaveLength(0);
    for (const retentionDays of [null, undefined, '7', 0, 8, 90, 7.5])
      expect(
        (await validate(Object.assign(new HistorySettingsDto(), { retentionDays }))).length,
      ).toBeGreaterThan(0);
  });
  it('requires explicit boolean confirmation to clear history', async () => {
    for (const confirmed of [false, 'true', undefined, null])
      expect(
        (await validate(Object.assign(new DeleteHistoryDto(), { confirmed }))).length,
      ).toBeGreaterThan(0);
    expect(await validate(Object.assign(new DeleteHistoryDto(), { confirmed: true }))).toHaveLength(
      0,
    );
  });
  it('checks membership before reading or changing history settings', async () => {
    const db = { $queryRaw: vi.fn(), $transaction: vi.fn() };
    const access = { requireMember: vi.fn().mockRejectedValue(new Error('Forbidden')) };
    const service = new AssistantHistoryService(db as never, access as never);
    const user = { id: 'member' } as never;
    await expect(service.settings(user, 'project')).rejects.toThrow('Forbidden');
    await expect(service.updateSettings(user, 'project', 7)).rejects.toThrow('Forbidden');
    await expect(service.removeAll(user, 'project', true)).rejects.toThrow('Forbidden');
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});
