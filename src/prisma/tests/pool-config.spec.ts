import { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../config/types/env.types.js';
const { adapterOptions } = vi.hoisted(() => ({ adapterOptions: vi.fn() }));
vi.mock('@prisma/adapter-pg', () => ({
  PrismaPg: class {
    constructor(options: unknown) {
      adapterOptions(options);
    }
  },
}));
vi.mock('../../generated/prisma/client.js', () => ({ PrismaClient: class {} }));
import { PrismaService } from '../services/prisma.service.js';

describe('Application database connection budget', () => {
  it('caps concurrent connections and bounds connection wait while preserving session transport', () => {
    new PrismaService(
      new ConfigService({
        DATABASE_URL: 'postgresql://unused/unused',
        DATABASE_SSL: false,
      }) as ConfigService<Env, true>,
    );
    expect(adapterOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        max: 3,
        connectionTimeoutMillis: 10000,
        idleTimeoutMillis: 10000,
        ssl: false,
      }),
    );
  });
  it('honors an explicitly configured smaller shared pool', () => {
    new PrismaService(
      new ConfigService({
        DATABASE_URL: 'postgresql://unused/unused',
        DATABASE_SSL: true,
        DATABASE_POOL_MAX: 2,
      }) as ConfigService<Env, true>,
    );
    expect(adapterOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ max: 2, ssl: { rejectUnauthorized: false } }),
    );
  });
});
