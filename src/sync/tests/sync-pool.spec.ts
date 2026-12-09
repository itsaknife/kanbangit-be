import { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Env } from '../../config/types/env.types.js';
import { SyncWorker } from '../workers/sync.worker.js';

function fixture(count: number, concurrency?: number, failUnlock = false) {
  const jobs = Array.from({ length: count }, (_, i) => ({ id: `job-${i}`, issueId: `issue-${i}` }));
  const db = { syncJob: { findMany: vi.fn(async () => jobs) } };
  const worker = new SyncWorker(
    db as never,
    {} as never,
    {} as never,
    new ConfigService({
      DATABASE_URL: 'postgresql://unused:unused@localhost/unused',
      DATABASE_SSL: false,
      SYNC_WORKER_CONCURRENCY: concurrency,
    }) as ConfigService<Env, true>,
  );
  const pool = (worker as unknown as { pool: Pool }).pool;
  const clients: {
    query: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    removeListener: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  }[] = [];
  const connect = vi.spyOn(pool, 'connect').mockImplementation((async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (failUnlock && sql.includes('pg_advisory_unlock')) throw new Error('unlock failed');
        return { rows: [{ locked: true }] };
      }),
      on: vi.fn(),
      removeListener: vi.fn(),
      release: vi.fn(),
    };
    clients.push(client);
    return client;
  }) as never);
  const process = vi.spyOn(worker, 'process').mockResolvedValue(undefined);
  return { worker, pool, clients, connect, process };
}

describe('Sync connection budget and release', () => {
  it('processes the whole queue using one lock connection by default', async () => {
    const f = fixture(8);
    try {
      expect(f.pool.options.max).toBe(1);
      await f.worker.drain();
      expect(f.connect).toHaveBeenCalledTimes(1);
      expect(f.process).toHaveBeenCalledTimes(8);
      expect(f.clients[0].release).toHaveBeenCalledWith(false);
    } finally {
      await f.worker.onModuleDestroy();
    }
  });
  it('does not acquire connections for an empty queue', async () => {
    const f = fixture(0);
    try {
      await f.worker.drain();
      expect(f.connect).not.toHaveBeenCalled();
    } finally {
      await f.worker.onModuleDestroy();
    }
  });
  it('does not open unused slots when there is only one job', async () => {
    const f = fixture(1, 5);
    try {
      await f.worker.drain();
      expect(f.connect).toHaveBeenCalledTimes(1);
    } finally {
      await f.worker.onModuleDestroy();
    }
  });
  it('destroys a connection after an unlock failure instead of returning a held session lock', async () => {
    const f = fixture(1, 1, true);
    try {
      await f.worker.drain();
      expect(f.clients[0].release).toHaveBeenCalledWith(true);
    } finally {
      await f.worker.onModuleDestroy();
    }
  });
});
