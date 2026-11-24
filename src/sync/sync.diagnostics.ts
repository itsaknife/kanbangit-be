export type SyncDrainStage =
  | 'queue-read'
  | 'pool-connect'
  | 'pool-idle'
  | 'slot-lock'
  | 'issue-lock'
  | 'issue-unlock'
  | 'slot-unlock';

class SyncDrainError extends Error {
  constructor(
    readonly stage: SyncDrainStage,
    cause: unknown,
  ) {
    super('Sync drain failed', { cause });
  }
}

export async function syncDrainStep<T>(stage: SyncDrainStage, operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (cause) {
    throw new SyncDrainError(stage, cause);
  }
}

/** Only emit controlled labels/codes, never provider messages, SQL, URLs or credentials. */
export function syncDrainDiagnostic(error: unknown, fallback: SyncDrainStage = 'queue-read') {
  const stage = error instanceof SyncDrainError ? error.stage : fallback;
  const codes: string[] = [];
  const messages: string[] = [];
  const visited = new Set<object>();
  function inspect(value: unknown, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 5 || visited.has(value)) return;
    visited.add(value);
    const item = value as Record<string, unknown>;
    for (const key of ['code', 'originalCode']) {
      const code = item[key];
      if (
        typeof code === 'string' &&
        /^(?:P\d{4}|[0-9]{2}[0-9A-Z]{3}|EACCES|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EPIPE)$/.test(
          code,
        )
      )
        codes.push(code);
    }
    if (typeof item.message === 'string') messages.push(item.message.slice(0, 2000));
    for (const key of ['cause', 'meta', 'driverAdapterError']) inspect(item[key], depth + 1);
    if (Array.isArray(item.errors)) item.errors.slice(0, 5).forEach((e) => inspect(e, depth + 1));
  }
  inspect(error);
  const message = messages.join(' ');
  const has = (...values: string[]) => values.some((value) => codes.includes(value));
  const reason =
    has('53300') || /max.?clients|too many (clients|connections)|pool.?size/i.test(message)
      ? 'connection-limit'
      : has('P2024', 'ETIMEDOUT') || /timeout|timed out/i.test(message)
        ? 'timeout'
        : has('P2021', 'P2022', '42P01', '42703')
          ? 'schema-mismatch'
          : has('P1000', '28P01', '28000')
            ? 'database-authentication'
            : has(
                  'ECONNRESET',
                  'ECONNREFUSED',
                  'EHOSTUNREACH',
                  'ENETUNREACH',
                  'ENOTFOUND',
                  'EPIPE',
                  'P1001',
                  'P1017',
                  '57P01',
                )
              ? 'connection-failure'
              : 'unknown';
  return `stage=${stage} codes=${[...new Set(codes)].join(',') || 'none'} reason=${reason}`;
}
