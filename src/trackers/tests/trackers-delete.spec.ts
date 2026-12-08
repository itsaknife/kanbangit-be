import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';

import { describe, expect, it, vi } from 'vitest';

import type { AccessService } from '../../access/services/access.service.js';

import type { PrismaService } from '../../prisma/services/prisma.service.js';

import type { User } from '../../generated/prisma/client.js';

import { TrackersService } from '../services/trackers.service.js';

function setup({ sequence = 1, issues = 0, missing = false, forbidden = false } = {}) {
  const tx = {
    $queryRaw: vi.fn(async () => []),
    tracker: {
      findFirst: vi.fn(async () => (missing ? null : { id: 'tracker', nextSequence: sequence })),
      delete: vi.fn(async () => ({})),
    },
    issue: { count: vi.fn(async () => issues) },
  };
  const access = {
    ownerTransaction: vi.fn(async (_user, _project, operation) => {
      if (forbidden) throw new ForbiddenException();
      return operation(tx);
    }),
  };
  const service = new TrackersService({} as PrismaService, access as unknown as AccessService);
  return {
    tx,
    access,
    remove: () => service.remove({ id: 'owner' } as User, 'project', 'tracker'),
  };
}

describe('Tracker deletion preserves Issue codes', () => {
  it('only deletes within the Owner transaction and correct Project after locking', async () => {
    const h = setup();
    expect(await h.remove()).toEqual({ id: 'tracker' });
    expect(h.tx.$queryRaw).toHaveBeenCalled();
    expect(h.tx.tracker.findFirst).toHaveBeenCalledWith({
      where: { id: 'tracker', repositoryId: 'project' },
    });
    expect(h.tx.issue.count).toHaveBeenCalledWith({
      where: { repoId: 'project', trackerId: 'tracker' },
    });
    expect(h.tx.tracker.delete).toHaveBeenCalledWith({
      where: { id: 'tracker', repositoryId: 'project' },
    });
  });
  it('rejects non-Owners, inactive membership and a Tracker outside this Project', async () => {
    const denied = setup({ forbidden: true });
    await expect(denied.remove()).rejects.toBeInstanceOf(ForbiddenException);
    expect(denied.tx.tracker.delete).not.toHaveBeenCalled();
    await expect(setup({ missing: true }).remove()).rejects.toBeInstanceOf(NotFoundException);
  });
  it('rejects current or soft-deleted Issues and previously issued codes even after reassignment', async () => {
    for (const options of [{ issues: 1 }, { sequence: 2 }]) {
      const h = setup(options);
      await expect(h.remove()).rejects.toBeInstanceOf(ConflictException);
      expect(h.tx.tracker.delete).not.toHaveBeenCalled();
    }
  });
  it('maps a concurrent foreign-key reference to a conflict without removing any Issue', async () => {
    const h = setup();
    h.tx.tracker.delete.mockRejectedValueOnce({ code: 'P2003' });
    await expect(h.remove()).rejects.toBeInstanceOf(ConflictException);
  });
});
