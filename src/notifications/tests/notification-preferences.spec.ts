import { describe, it, expect, vi } from 'vitest';

import { validateSync } from 'class-validator';

import { NotificationPreferencesController } from '../controllers/notification-preferences.controller.js';
import { NotificationPreferencesDto } from '../dto/notification-preferences-controller.dto.js';

import { preferenceDefaults } from '../constants/notification-rules.constants.js';

import type { CollaborationAccess } from '../../collaboration/services/collaboration-access.service.js';

import type { User } from '../../generated/prisma/client.js';

describe('notification preferences', () => {
  const user = { id: 'user' } as User;
  function fixture() {
    const tx = {
      notificationPreference: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({ emailMention: false })),
      },
    };
    const access = {
      transaction: vi.fn(async (_user: User, _project: string, fn: (db: typeof tx) => unknown) =>
        fn(tx),
      ),
    };
    return {
      tx,
      access,
      controller: new NotificationPreferencesController(access as unknown as CollaborationAccess),
    };
  }
  it('returns all defaults for an active member before any preference has been stored', async () => {
    const { controller, access } = fixture();
    expect(await controller.get(user, 'project')).toEqual({
      assignment: true,
      mention: true,
      status: true,
      deadline: true,
      emailAssignment: false,
      emailMention: false,
      emailStatus: false,
      emailDeadline: false,
      retentionDays: null,
      projectId: 'project',
    });
    expect(access.transaction).toHaveBeenCalledWith(user, 'project', expect.any(Function));
  });
  it('persists a partial patch and only permits the current user/project', async () => {
    const { controller, tx } = fixture();
    await controller.update(user, 'project', {
      emailMention: false,
      userId: 'victim',
      repositoryId: 'other',
    } as NotificationPreferencesDto);
    expect(tx.notificationPreference.upsert).toHaveBeenCalledWith({
      where: { userId_repositoryId: { userId: 'user', repositoryId: 'project' } },
      create: {
        userId: 'user',
        repositoryId: 'project',
        ...preferenceDefaults,
        retentionDays: null,
        emailMention: false,
      },
      update: { emailMention: false },
    });
  });
  it('allows explicit email opt-in without enabling other categories or changing other projects', async () => {
    const { controller, tx } = fixture();
    await controller.update(user, 'project', { emailStatus: true });
    expect(tx.notificationPreference.upsert).toHaveBeenCalledWith({
      where: { userId_repositoryId: { userId: 'user', repositoryId: 'project' } },
      create: {
        userId: 'user',
        repositoryId: 'project',
        ...preferenceDefaults,
        retentionDays: null,
        emailStatus: true,
      },
      update: { emailStatus: true },
    });
  });
  it('denies nonmembers through the shared locked membership check', async () => {
    const { controller, access, tx } = fixture();
    access.transaction.mockRejectedValueOnce(new Error('inactive member'));
    await expect(controller.get(user, 'project')).rejects.toThrow('inactive member');
    expect(tx.notificationPreference.findUnique).not.toHaveBeenCalled();
  });
  it('denies retention changes by nonmembers before persisting any policy', async () => {
    const { controller, access, tx } = fixture();
    access.transaction.mockRejectedValueOnce(new Error('inactive member'));
    await expect(controller.update(user, 'project', { retentionDays: 7 })).rejects.toThrow(
      'inactive member',
    );
    expect(tx.notificationPreference.upsert).not.toHaveBeenCalled();
  });
  it('validates real boolean patches rather than truthy strings', () => {
    expect(
      validateSync(Object.assign(new NotificationPreferencesDto(), { emailDeadline: 'false' }))
        .length,
    ).toBe(1);
    expect(
      validateSync(Object.assign(new NotificationPreferencesDto(), { emailDeadline: false })),
    ).toEqual([]);
  });
  it.each([null, 7, 14, 30, 90])(
    'accepts retention %s without changing other users, projects or channels',
    async (retentionDays) => {
      const { controller, tx } = fixture();
      const body = Object.assign(new NotificationPreferencesDto(), { retentionDays });
      expect(validateSync(body)).toEqual([]);
      await controller.update(user, 'project', body);
      expect(tx.notificationPreference.upsert).toHaveBeenCalledWith({
        where: { userId_repositoryId: { userId: 'user', repositoryId: 'project' } },
        create: { userId: 'user', repositoryId: 'project', ...preferenceDefaults, retentionDays },
        update: { retentionDays },
      });
    },
  );
  it.each([0, -1, 28, 7.5, '7', true])(
    'rejects unsupported retention %s through validation and direct calls',
    async (retentionDays) => {
      const { controller, tx } = fixture();
      const body = Object.assign(new NotificationPreferencesDto(), { retentionDays });
      expect(validateSync(body)).toHaveLength(1);
      expect(() => controller.update(user, 'project', body)).toThrow();
      expect(tx.notificationPreference.upsert).not.toHaveBeenCalled();
    },
  );
});
