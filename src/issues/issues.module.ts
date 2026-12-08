import { Module } from '@nestjs/common';

import { AccessModule } from '../access/access.module.js';

import { AiModule } from '../ai/ai.module.js';

import { AuthModule } from '../auth/auth.module.js';

import { GithubModule } from '../github/github.module.js';

import { RealtimeModule } from '../realtime/realtime.module.js';

import { IssuesController } from './controllers/issues.controller.js';

import { IssuesService } from './services/issues.service.js';

import { IssueDeletionController } from './controllers/issue-deletion.controller.js';

import { IssueDeletionService } from './services/issue-deletion.service.js';

import { CollaborationAccess } from '../collaboration/services/collaboration-access.service.js';

@Module({
  imports: [AuthModule, AccessModule, GithubModule, RealtimeModule, AiModule],
  controllers: [IssuesController, IssueDeletionController],
  providers: [IssuesService, IssueDeletionService, CollaborationAccess],
  exports: [IssuesService],
})
export class IssuesModule {}
