import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decrypt } from '../../common/utils/crypto.js';
import type { Env } from '../../config/types/env.types.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import { IdentityService } from '../services/identity.service.js';

const encryptionKey = '0123456789abcdef'.repeat(4);

describe('GitHub expiring OAuth credentials', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requests offline access and stores encrypted access and refresh credentials with expirations', async () => {
    const config = new ConfigService({
      API_URL: 'https://api.example.test',
      GITHUB_CLIENT_ID: 'github-client',
      GITHUB_CLIENT_SECRET: 'github-secret',
      TOKEN_ENCRYPTION_KEY: encryptionKey,
    }) as ConfigService<Env, true>;
    const service = new IdentityService({} as PrismaService, config);
    const authorizeUrl = new URL(service.authorize('GITHUB', 'state-token'));
    expect(authorizeUrl.searchParams.get('scope')?.split(' ')).toContain('offline_access');

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/login/oauth/access_token'))
        return Response.json({
          access_token: 'github-access',
          expires_in: 28800,
          refresh_token: 'github-refresh',
          refresh_token_expires_in: 15897600,
        });
      if (url.endsWith('/user'))
        return Response.json({
          id: 37,
          login: 'octo-user',
          name: 'Octo User',
          avatar_url: 'https://github.test/avatar.png',
        });
      if (url.endsWith('/user/emails'))
        return Response.json([{ email: 'octo@example.test', primary: true, verified: true }]);
      throw new Error(`Unexpected GitHub request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const identity = await service.exchange('GITHUB', 'oauth-code');

    expect(decrypt(identity.accessToken!, encryptionKey)).toBe('github-access');
    expect(decrypt(identity.refreshToken!, encryptionKey)).toBe('github-refresh');
    expect(identity.accessTokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(identity.refreshTokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    {
      missing: 'refresh token',
      response: {
        access_token: 'github-access',
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
      },
    },
    {
      missing: 'refresh-token expiration',
      response: {
        access_token: 'github-access',
        expires_in: 28800,
        refresh_token: 'github-refresh',
      },
    },
  ])('rejects GitHub OAuth when $missing is absent', async ({ response }) => {
    const config = new ConfigService({
      API_URL: 'https://api.example.test',
      GITHUB_CLIENT_ID: 'github-client',
      GITHUB_CLIENT_SECRET: 'github-secret',
      TOKEN_ENCRYPTION_KEY: encryptionKey,
    }) as ConfigService<Env, true>;
    const service = new IdentityService({} as PrismaService, config);
    const fetchMock = vi.fn(async () => Response.json(response));
    vi.stubGlobal('fetch', fetchMock);

    await expect(service.exchange('GITHUB', 'oauth-code')).rejects.toThrow(
      'GitHub OAuth không trả đủ thông tin credential hợp lệ',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
