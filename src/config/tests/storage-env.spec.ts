import { describe, expect, it } from 'vitest';

import { ConfigModule, ConfigService } from '@nestjs/config';

import { Test } from '@nestjs/testing';

import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';

import { tmpdir } from 'node:os';

import { join } from 'node:path';

import { validateEnv } from '../env.js';

import {
  createAttachmentStore,
  SupabaseAttachmentStore,
} from '../../comments/adapters/attachment-object-store.js';

describe('storage configuration through Nest .env validation', () => {
  it('preserves .env-only storage settings instead of silently selecting local disk', async () => {
    const values = {
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/test',
      GITHUB_CLIENT_ID: 'id',
      GITHUB_CLIENT_SECRET: 'secret',
      GITHUB_WEBHOOK_SECRET: 'whsec',
      JWT_SECRET: 'a-long-enough-secret',
      TOKEN_ENCRYPTION_KEY: 'a'.repeat(64),
      WEBHOOK_URL: 'https://example.test/webhook',
      ATTACHMENT_STORAGE_DRIVER: 'supabase',
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-server-secret',
      SUPABASE_ATTACHMENT_BUCKET: 'test-attachments',
    };
    const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
    const directory = await mkdtemp(join(tmpdir(), 'kanbangit-storage-env-'));
    const file = join(directory, '.env');
    let module:
      Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>> | undefined;
    try {
      for (const key of Object.keys(values)) delete process.env[key];
      await writeFile(
        file,
        Object.entries(values)
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
      );
      module = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            envFilePath: file,
            ignoreEnvVars: true,
            skipProcessEnv: true,
            validate: validateEnv,
          }),
        ],
      }).compile();
      const config = module.get(ConfigService);
      expect(config.get('ATTACHMENT_STORAGE_DRIVER')).toBe('supabase');
      expect(config.get('SUPABASE_URL')).toBe(values.SUPABASE_URL);
      expect(config.get('SUPABASE_SERVICE_ROLE_KEY')).toBe(values.SUPABASE_SERVICE_ROLE_KEY);
      expect(config.get('SUPABASE_ATTACHMENT_BUCKET')).toBe('test-attachments');
      expect(createAttachmentStore(config)).toBeInstanceOf(SupabaseAttachmentStore);
    } finally {
      await module?.close();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await unlink(file);
      await rmdir(directory);
    }
  });
});
