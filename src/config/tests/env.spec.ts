import { describe, expect, it } from 'vitest';

import { validateEnv } from '../env.js';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  GITHUB_CLIENT_ID: 'id',
  GITHUB_CLIENT_SECRET: 'secret',
  GITHUB_WEBHOOK_SECRET: 'whsec',
  JWT_SECRET: 'a-long-enough-secret',
  TOKEN_ENCRYPTION_KEY: 'a'.repeat(64),
  WEBHOOK_URL: 'https://smee.io/abc',
};

describe('validateEnv', () => {
  it('budgets shared and worker pools conservatively by default', () => {
    const env = validateEnv(valid);
    expect(env.DATABASE_POOL_MAX).toBe(3);
    expect(env.SYNC_WORKER_CONCURRENCY).toBe(1);
    expect(
      validateEnv({ ...valid, DATABASE_POOL_MAX: '2', SYNC_WORKER_CONCURRENCY: '2' }),
    ).toMatchObject({ DATABASE_POOL_MAX: 2, SYNC_WORKER_CONCURRENCY: 2 });
  });
  it.each(['0', '-1', '1.5', 'NaN', 'Infinity', '11'])(
    'rejects invalid DATABASE_POOL_MAX=%s',
    (value) => {
      expect(() => validateEnv({ ...valid, DATABASE_POOL_MAX: value })).toThrow(
        'DATABASE_POOL_MAX',
      );
    },
  );
  it.each(['0', '-1', '1.5', 'NaN', '6'])('rejects invalid SYNC_WORKER_CONCURRENCY=%s', (value) => {
    expect(() => validateEnv({ ...valid, SYNC_WORKER_CONCURRENCY: value })).toThrow(
      'SYNC_WORKER_CONCURRENCY',
    );
  });
  it('keeps and trims attachment storage variables from .env', () => {
    const env = validateEnv({
      ...valid,
      ATTACHMENT_STORAGE_DRIVER: ' supabase ',
      SUPABASE_URL: ' https://example.supabase.co ',
      SUPABASE_SERVICE_ROLE_KEY: ' test-secret ',
      SUPABASE_ATTACHMENT_BUCKET: ' private-files ',
    });
    expect(env.ATTACHMENT_STORAGE_DRIVER).toBe('supabase');
    expect(env.SUPABASE_URL).toBe('https://example.supabase.co');
    expect(env.SUPABASE_SERVICE_ROLE_KEY).toBe('test-secret');
    expect(env.SUPABASE_ATTACHMENT_BUCKET).toBe('private-files');
    expect(validateEnv(valid).SUPABASE_ATTACHMENT_BUCKET).toBe('attachments');
  });
  it('keeps system Gmail credentials separate from Google login and trims environment values', () => {
    const env = validateEnv({
      ...valid,
      GOOGLE_CLIENT_ID: 'login-client',
      GOOGLE_CLIENT_SECRET: 'login-secret',
      GMAIL_CLIENT_ID: ' mail-client ',
      GMAIL_CLIENT_SECRET: ' mail-secret ',
      GMAIL_REFRESH_TOKEN: ' refresh-token ',
      GMAIL_SENDER_EMAIL: ' sender@example.test ',
    });
    expect(env.GMAIL_CLIENT_ID).toBe('mail-client');
    expect(env.GMAIL_CLIENT_SECRET).toBe('mail-secret');
    expect(env.GMAIL_REFRESH_TOKEN).toBe('refresh-token');
    expect(env.GMAIL_SENDER_EMAIL).toBe('sender@example.test');
    expect(env.GOOGLE_CLIENT_ID).toBe('login-client');
    expect(validateEnv(valid).GMAIL_REFRESH_TOKEN).toBeUndefined();
  });
  it('điền giá trị mặc định cho biến không bắt buộc', () => {
    const env = validateEnv(valid);
    expect(env.PORT).toBe(4000);
    expect(env.FRONTEND_URL).toBe('http://localhost:3000');
    expect(env.TZ_OFFSET_MINUTES).toBe(420);
    expect(env.GEMINI_API_KEY).toBeUndefined();
  });

  it('báo lỗi rõ ràng khi thiếu biến bắt buộc', () => {
    const { DATABASE_URL: _omit, ...rest } = valid;
    expect(() => validateEnv(rest)).toThrow('DATABASE_URL');
  });

  it('từ chối khóa mã hóa sai độ dài', () => {
    expect(() => validateEnv({ ...valid, TOKEN_ENCRYPTION_KEY: 'abc' })).toThrow(
      'TOKEN_ENCRYPTION_KEY',
    );
  });

  it('bỏ dấu / ở cuối địa chỉ', () => {
    expect(validateEnv({ ...valid, FRONTEND_URL: 'http://localhost:3000/' }).FRONTEND_URL).toBe(
      'http://localhost:3000',
    );
  });
});
