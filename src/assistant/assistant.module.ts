import { AssistantHistoryService } from './services/assistant-history.service.js';

import { Module } from '@nestjs/common';

import { AiModule } from '../ai/ai.module.js';

import { AuthModule } from '../auth/auth.module.js';

import { AccessModule } from '../access/access.module.js';

import { IssuesModule } from '../issues/issues.module.js';

import { DashboardService } from '../dashboard/services/dashboard.service.js';

import { AssistantService } from './services/assistant.service.js';

import { AssistantController } from './controllers/assistant.controller.js';
import { RealtimeModule } from '../realtime/realtime.module.js';

@Module({
  imports: [AiModule, AuthModule, AccessModule, IssuesModule, RealtimeModule],
  providers: [AssistantService, DashboardService, AssistantHistoryService],
  controllers: [AssistantController],
})
export class AssistantModule {}
