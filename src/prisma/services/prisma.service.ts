import { Injectable } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { PrismaPg } from '@prisma/adapter-pg';
import {
  DEFAULT_DATABASE_POOL_MAX,
  DATABASE_CONNECT_TIMEOUT_MS,
  DATABASE_IDLE_TIMEOUT_MS,
} from '../../common/constants/database-pool.constants.js';

import type { Env } from '../../config/types/env.types.js';

import { PrismaClient } from '../../generated/prisma/client.js';

/** Kết nối database dùng chung cho toàn bộ ứng dụng. */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(config: ConfigService<Env, true>) {
    const useSsl = config.get('DATABASE_SSL', { infer: true });
    super({
      adapter: new PrismaPg({
        connectionString: config.get('DATABASE_URL', { infer: true }),
        // Supabase dùng chứng chỉ riêng nên không kiểm tra chuỗi chứng chỉ, vẫn mã hóa đường truyền
        ssl: useSsl ? { rejectUnauthorized: false } : false,
        max: config.get('DATABASE_POOL_MAX', { infer: true }) ?? DEFAULT_DATABASE_POOL_MAX,
        connectionTimeoutMillis: DATABASE_CONNECT_TIMEOUT_MS,
        idleTimeoutMillis: DATABASE_IDLE_TIMEOUT_MS,
      }),
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
