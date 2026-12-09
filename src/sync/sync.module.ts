import { Module } from '@nestjs/common';

import { AccessModule } from '../access/access.module.js';

import { AuthModule } from '../auth/auth.module.js';

import { GithubModule } from '../github/github.module.js';

import { RealtimeModule } from '../realtime/realtime.module.js';

import { SyncController } from './controllers/sync.controller.js';

import { SyncService } from './services/sync.service.js';

import { SyncWorker } from './workers/sync.worker.js';

@Module({
  imports: [AccessModule, AuthModule, GithubModule, RealtimeModule],
  controllers: [SyncController],
  providers: [SyncService, SyncWorker],
})
export class SyncModule {}
