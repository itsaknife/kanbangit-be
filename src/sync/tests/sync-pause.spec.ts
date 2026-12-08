import { describe, it, expect, vi } from 'vitest';

import { SyncService } from '../services/sync.service.js';

function fixture() {
  const project = { providerType: 'GITHUB', githubSyncEnabled: false };
  const tx = {
    repository: { findUniqueOrThrow: vi.fn(async () => project) },
    issue: { findMany: vi.fn(async () => []) },
    syncJob: { create: vi.fn(), update: vi.fn() },
  };
  const db = {
    issue: {
      findFirst: vi.fn(async () => ({ id: 'issue', syncStatus: 'PENDING_SYNC' })),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
    },
    syncJob: { findFirst: vi.fn(async () => null) },
  };
  const access = {
    requireMember: vi.fn(async () => ({ connected: project, member: { role: 'OWNER' } })),
    requireConnectedOwner: vi.fn(async () => ({ connected: project })),
    ownerTransaction: vi.fn(async (_user, _id, action) => action(tx)),
  };
  return { project, tx, service: new SyncService(db as never, access as never, {} as never) };
}

describe('Paused outbound sync API', () => {
  it('returns pause state and disables retry even for an Owner', async () => {
    const f = fixture();
    expect(await f.service.info({} as never, 'project', 'issue')).toMatchObject({
      githubSyncEnabled: false,
      canRetry: false,
    });
    expect(await f.service.queue({} as never, 'project', 1, 20)).toMatchObject({
      githubSyncEnabled: false,
    });
    await expect(f.service.retry({} as never, 'project', 'issue')).rejects.toMatchObject({
      status: 400,
    });
    expect(f.tx.issue.findMany).not.toHaveBeenCalled();
    expect(f.tx.syncJob.create).not.toHaveBeenCalled();
    expect(f.tx.syncJob.update).not.toHaveBeenCalled();
  });
});
