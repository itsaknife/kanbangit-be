import { Module } from '@nestjs/common';

import { AccessModule } from '../access/access.module.js';

import { AuthModule } from '../auth/auth.module.js';

import { AiController } from './controllers/ai.controller.js';

import { DuplicateService } from './services/duplicate.service.js';

import { EmbeddingService } from './services/embedding.service.js';

import { GeminiService } from './services/gemini.service.js';

import { WeeklySummaryService } from './services/weekly-summary.service.js';

import { RealtimeModule } from '../realtime/realtime.module.js';

@Module({
  imports: [AuthModule, AccessModule, RealtimeModule],
  controllers: [AiController],
  providers: [GeminiService, EmbeddingService, DuplicateService, WeeklySummaryService],
  exports: [EmbeddingService, GeminiService],
})
export class AiModule {}
