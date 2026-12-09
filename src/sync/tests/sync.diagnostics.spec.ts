import { describe, expect, it } from 'vitest';

import { syncDrainDiagnostic, syncDrainStep } from '../utils/sync.diagnostics.js';

describe('SyncWorker safe drain diagnostics', () => {
  it.each([
    [
      'pool-connect',
      Object.assign(new Error('Max clients reached'), { code: '53300' }),
      'connection-limit',
    ],
    ['slot-lock', new Error('Connection terminated due to connection timeout'), 'timeout'],
    [
      'issue-lock',
      Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }),
      'connection-failure',
    ],
    ['issue-unlock', { code: 'P2022', message: 'column missing' }, 'schema-mismatch'],
    [
      'slot-unlock',
      { code: '28P01', message: 'password authentication failed' },
      'database-authentication',
    ],
  ] as const)(
    'preserves phase %s without exposing raw exceptions',
    async (stage, cause, reason) => {
      try {
        await syncDrainStep(stage, async () => {
          throw cause;
        });
        throw new Error('expected failure');
      } catch (error) {
        expect(syncDrainDiagnostic(error)).toContain(`stage=${stage}`);
        expect(syncDrainDiagnostic(error)).toContain(`reason=${reason}`);
        expect((error as Error).cause).toBe(cause);
      }
    },
  );
  it('extracts nested Prisma/pg adapter codes while suppressing SQL, URLs, tokens and provider text', () => {
    const error = {
      code: 'P2010',
      message: 'SELECT token FROM secret_table postgres://user:password@private-host',
      meta: {
        driverAdapterError: {
          cause: { originalCode: '53300', message: 'Max clients reached: raw provider payload' },
        },
      },
    };
    expect(syncDrainDiagnostic(error)).toBe(
      'stage=queue-read codes=P2010,53300 reason=connection-limit',
    );
    expect(syncDrainDiagnostic(error)).not.toMatch(/SELECT|password|token|private-host|payload/);
  });
  it('handles aggregate/circular/unknown failures without logging arbitrary error codes or messages', () => {
    const error = {
      code: 'secret-provider-payload',
      message: 'private body',
      cause: {} as unknown,
    };
    error.cause = error;
    expect(syncDrainDiagnostic(error)).toBe('stage=queue-read codes=none reason=unknown');
    expect(
      syncDrainDiagnostic(
        new AggregateError([Object.assign(new Error('secret'), { code: 'ETIMEDOUT' })]),
      ),
    ).toContain('reason=timeout');
    expect(syncDrainDiagnostic(undefined, 'pool-idle')).toBe(
      'stage=pool-idle codes=none reason=unknown',
    );
  });
  it('passes successful operations through unchanged', async () => {
    const value = { queued: 1 };
    expect(await syncDrainStep('queue-read', async () => value)).toBe(value);
  });
});
