import type { Env } from './types/env.types.js';
import {
  DEFAULT_DATABASE_POOL_MAX,
  DEFAULT_SYNC_WORKER_CONCURRENCY,
} from '../common/constants/database-pool.constants.js';

function required(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Thiếu biến môi trường ${key}. Xem file .env.example.`);
  }
  return value.trim();
}

function optional(raw: Record<string, unknown>, key: string, fallback: string): string {
  const value = raw[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function toNumber(key: string, value: string): number {
  const parsed = Number(value);
  if (Number.isNaN(parsed)) throw new Error(`Biến môi trường ${key} phải là số.`);
  return parsed;
}

function poolLimit(
  raw: Record<string, unknown>,
  key: string,
  fallback: number,
  maximum: number,
): number {
  const value = Number(optional(raw, key, String(fallback)));
  if (!Number.isInteger(value) || value < 1 || value > maximum)
    throw new Error(`${key} phải là số nguyên từ 1 đến ${maximum}.`);
  return value;
}

/** Kiểm tra cấu hình ngay khi khởi động, không chờ lỗi lúc xử lý request. */
export function validateEnv(raw: Record<string, unknown>): Env {
  const jwtSecret = required(raw, 'JWT_SECRET');
  if (jwtSecret.length < 16) throw new Error('JWT_SECRET cần ít nhất 16 ký tự.');

  const encryptionKey = required(raw, 'TOKEN_ENCRYPTION_KEY');
  if (!/^[0-9a-fA-F]{64}$/.test(encryptionKey)) {
    throw new Error(
      "TOKEN_ENCRYPTION_KEY phải là 64 ký tự hex. Tạo bằng: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
    );
  }

  return {
    NODE_ENV: optional(raw, 'NODE_ENV', 'development'),
    PORT: toNumber('PORT', optional(raw, 'PORT', '4000')),
    FRONTEND_URL: optional(raw, 'FRONTEND_URL', 'http://localhost:3000').replace(/\/$/, ''),
    API_URL: optional(raw, 'API_URL', 'http://localhost:4000').replace(/\/$/, ''),
    WEBHOOK_URL: required(raw, 'WEBHOOK_URL'),
    DATABASE_URL: required(raw, 'DATABASE_URL'),
    DATABASE_SSL: optional(raw, 'DATABASE_SSL', 'true') !== 'false',
    DATABASE_POOL_MAX: poolLimit(raw, 'DATABASE_POOL_MAX', DEFAULT_DATABASE_POOL_MAX, 10),
    SYNC_WORKER_CONCURRENCY: poolLimit(
      raw,
      'SYNC_WORKER_CONCURRENCY',
      DEFAULT_SYNC_WORKER_CONCURRENCY,
      5,
    ),
    SYNC_WORKER_ENABLED:
      optional(raw, 'SYNC_WORKER_ENABLED', raw.NODE_ENV === 'test' ? 'false' : 'true') !== 'false',
    NOTIFICATION_WORKER_ENABLED:
      optional(raw, 'NOTIFICATION_WORKER_ENABLED', raw.NODE_ENV === 'test' ? 'false' : 'true') !==
      'false',
    GMAIL_CLIENT_ID: optional(raw, 'GMAIL_CLIENT_ID', '') || undefined,
    GMAIL_CLIENT_SECRET: optional(raw, 'GMAIL_CLIENT_SECRET', '') || undefined,
    GMAIL_REFRESH_TOKEN: optional(raw, 'GMAIL_REFRESH_TOKEN', '') || undefined,
    GMAIL_SENDER_EMAIL: optional(raw, 'GMAIL_SENDER_EMAIL', '') || undefined,
    ATTACHMENT_STORAGE_PATH: optional(raw, 'ATTACHMENT_STORAGE_PATH', '') || undefined,
    ATTACHMENT_STORAGE_DRIVER: optional(raw, 'ATTACHMENT_STORAGE_DRIVER', '') || undefined,
    SUPABASE_URL: optional(raw, 'SUPABASE_URL', '') || undefined,
    SUPABASE_SERVICE_ROLE_KEY: optional(raw, 'SUPABASE_SERVICE_ROLE_KEY', '') || undefined,
    SUPABASE_ATTACHMENT_BUCKET: optional(raw, 'SUPABASE_ATTACHMENT_BUCKET', 'attachments'),
    GOOGLE_CLIENT_ID: optional(raw, 'GOOGLE_CLIENT_ID', '') || undefined,
    GOOGLE_CLIENT_SECRET: optional(raw, 'GOOGLE_CLIENT_SECRET', '') || undefined,
    GITHUB_CLIENT_ID: required(raw, 'GITHUB_CLIENT_ID'),
    GITHUB_CLIENT_SECRET: required(raw, 'GITHUB_CLIENT_SECRET'),
    GITHUB_WEBHOOK_SECRET: required(raw, 'GITHUB_WEBHOOK_SECRET'),
    JWT_SECRET: jwtSecret,
    TOKEN_ENCRYPTION_KEY: encryptionKey,
    TZ_OFFSET_MINUTES: toNumber('TZ_OFFSET_MINUTES', optional(raw, 'TZ_OFFSET_MINUTES', '420')),
    GEMINI_API_KEY: optional(raw, 'GEMINI_API_KEY', '') || undefined,
    AI_ALLOW_NON_PUBLIC_PROJECTS: optional(raw, 'AI_ALLOW_NON_PUBLIC_PROJECTS', 'false') === 'true',
    GEMINI_MODEL: optional(raw, 'GEMINI_MODEL', 'gemini-3.5-flash-lite'),
    GEMINI_EMBEDDING_MODEL: optional(raw, 'GEMINI_EMBEDDING_MODEL', 'gemini-embedding-001'),
    DUPLICATE_MIN_SIMILARITY: toNumber(
      'DUPLICATE_MIN_SIMILARITY',
      optional(raw, 'DUPLICATE_MIN_SIMILARITY', '0.6'),
    ),
  };
}
