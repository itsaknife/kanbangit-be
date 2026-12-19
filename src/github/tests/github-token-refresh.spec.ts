import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decrypt, encrypt } from '../../common/utils/crypto.js';
import type { Env } from '../../config/types/env.types.js';
import type { User } from '../../generated/prisma/client.js';
import { GithubService } from '../services/github.service.js';

const user = { id: 'user-1' } as User;
const key = '0123456789abcdef'.repeat(4);

function fixture() {
  const row: Record<string, any> = {
    id: 'identity-1',
    userId: user.id,
    provider: 'GITHUB',
    accessToken: encrypt('old-access', key),
    refreshToken: encrypt('old-refresh', key),
    accessTokenExpiresAt: new Date(Date.now() - 1000),
    refreshTokenExpiresAt: new Date(Date.now() + 86400000),
    needsReauth: false,
  };
  const authIdentity = {
    findUnique: vi.fn(async () => ({ ...row })),
    update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      Object.assign(row, data);
      return { ...row };
    }),
    updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      Object.assign(row, data);
      return { count: 1 };
    }),
  };
  const tx = {
    $queryRaw: vi.fn(async () => []),
    authIdentity: {
      findUnique: vi.fn(async () => ({ ...row })),
      update: authIdentity.update,
    },
  };
  let tail = Promise.resolve();
  const prisma = {
    authIdentity,
    $transaction: vi.fn((callback: (transaction: typeof tx) => Promise<unknown>) => {
      const run = tail.then(() => callback(tx));
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    }),
  };
  const service = new GithubService(
    new ConfigService({
      TOKEN_ENCRYPTION_KEY: key,
      GITHUB_CLIENT_ID: 'client-id',
      GITHUB_CLIENT_SECRET: 'client-secret',
    }) as ConfigService<Env, true>,
    prisma as never,
  );
  return { service, row };
}

afterEach(() => vi.unstubAllGlobals());

describe('GitHub OAuth expiring-token refresh', () => {
  it('rotates and encrypts both tokens before the access token expires', async () => {
    const f = fixture();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('old-refresh');
      return Response.json({
        access_token: 'new-access',
        expires_in: 28800,
        refresh_token: 'rotated-refresh',
        refresh_token_expires_in: 15897600,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = await f.service.client(user);

    expect(client).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decrypt(f.row.accessToken, key)).toBe('new-access');
    expect(decrypt(f.row.refreshToken, key)).toBe('rotated-refresh');
    expect(f.row.accessTokenExpiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(f.row.refreshTokenExpiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(f.row.needsReauth).toBe(false);
  });

  it('serializes concurrent refreshes so a rotated refresh token is used only once', async () => {
    const f = fixture();
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return Response.json({
        access_token: 'new-access',
        expires_in: 28800,
        refresh_token: 'rotated-refresh',
        refresh_token_expires_in: 15897600,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await Promise.all([f.service.client(user), f.service.client(user), f.service.client(user)]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decrypt(f.row.refreshToken, key)).toBe('rotated-refresh');
  });

  it('marks a revoked refresh token for reconnect and returns a GitHub-specific error', async () => {
    const f = fixture();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'bad_verification_code' }, { status: 400 })),
    );

    await expect(f.service.client(user)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'GITHUB_REAUTH_REQUIRED' }),
    });
    expect(f.row.needsReauth).toBe(true);
  });

  it('does not require reconnect after a temporary network failure', async () => {
    const f = fixture();
    const networkError = new TypeError('fetch failed');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(networkError));

    await expect(f.service.client(user)).rejects.toBe(networkError);

    expect(f.row.needsReauth).toBe(false);
    expect(decrypt(f.row.refreshToken, key)).toBe('old-refresh');
  });

  it('keeps credentials retryable when GitHub is temporarily unavailable', async () => {
    const f = fixture();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 })),
    );

    await expect(f.service.client(user)).rejects.toThrow('GitHub token refresh temporarily failed');

    expect(f.row.needsReauth).toBe(false);
    expect(decrypt(f.row.refreshToken, key)).toBe('old-refresh');
  });

  it.each([
    {
      missing: 'rotated refresh token',
      payload: {
        access_token: 'new-access',
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
      },
    },
    {
      missing: 'rotated refresh-token expiration',
      payload: {
        access_token: 'new-access',
        expires_in: 28800,
        refresh_token: 'rotated-refresh',
      },
    },
  ])('requires a new $missing before storing refreshed credentials', async ({ payload }) => {
    const f = fixture();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(payload)),
    );

    await expect(f.service.client(user)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'GITHUB_REAUTH_REQUIRED' }),
    });

    expect(f.row).toMatchObject({
      accessToken: null,
      accessTokenExpiresAt: null,
      refreshToken: null,
      refreshTokenExpiresAt: null,
      needsReauth: true,
    });
  });

  it('refreshes once and retries a GitHub request that returns 401 before the recorded expiry', async () => {
    const f = fixture();
    let refreshCount = 0;
    let apiCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/login/oauth/access_token')) {
        refreshCount += 1;
        return Response.json({
          access_token: `new-access-${refreshCount}`,
          expires_in: 28800,
          refresh_token: `rotated-refresh-${refreshCount}`,
          refresh_token_expires_in: 15897600,
        });
      }
      apiCount += 1;
      if (apiCount === 1) return Response.json({ message: 'Bad credentials' }, { status: 401 });
      return Response.json({ id: 37, login: 'octo-user' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const octokit = await f.service.client(user);
    const response = await octokit.rest.users.getAuthenticated();

    expect(response.data.login).toBe('octo-user');
    expect(refreshCount).toBe(2);
    expect(apiCount).toBe(2);
    expect(decrypt(f.row.refreshToken, key)).toBe('rotated-refresh-2');
  });

  it('coalesces concurrent 401 recovery after the first request rotates credentials', async () => {
    const f = fixture();
    let refreshCount = 0;
    let apiCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/login/oauth/access_token')) {
        refreshCount += 1;
        return Response.json({
          access_token: 'rotated-access',
          expires_in: 28800,
          refresh_token: 'rotated-refresh',
          refresh_token_expires_in: 15897600,
        });
      }
      apiCount += 1;
      if (apiCount <= 2) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return Response.json({ message: 'Bad credentials' }, { status: 401 });
      }
      return Response.json({ id: 37, login: 'octo-user' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const clients = await Promise.all([f.service.client(user), f.service.client(user)]);
    // Both clients share the credentials renewed during initial client creation.
    refreshCount = 0;
    const results = await Promise.all(
      clients.map((client) => client.rest.users.getAuthenticated()),
    );

    expect(results.map((result) => result.data.login)).toEqual(['octo-user', 'octo-user']);
    expect(refreshCount).toBe(1);
    expect(apiCount).toBe(4);
  });

  it('does not lock or refresh a legacy non-expiring GitHub credential on every request', async () => {
    const f = fixture();
    f.row.accessTokenExpiresAt = null;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await f.service.client(user);

    expect(freshTransactionCalls(f)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function freshTransactionCalls(f: ReturnType<typeof fixture>) {
  return (f.service as unknown as { prisma: { $transaction: ReturnType<typeof vi.fn> } }).prisma
    .$transaction.mock.calls.length;
}
