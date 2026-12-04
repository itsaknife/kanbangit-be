import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AiModule } from '../ai/ai.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { GithubModule } from '../github/github.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { IssuesController } from './issues.controller.js';
import { IssuesService } from './issues.service.js';
import { IssueDeletionController } from './issue-deletion.controller.js';
import { IssueDeletionService } from './issue-deletion.service.js';
import { CollaborationAccess } from '../collaboration/collaboration-access.service.js';

@Module({
  imports: [AuthModule, AccessModule, GithubModule, RealtimeModule, AiModule],
  controllers: [IssuesController, IssueDeletionController],
  providers: [IssuesService, IssueDeletionService, CollaborationAccess],
  exports: [IssuesService],
})
export class IssuesModule {}
