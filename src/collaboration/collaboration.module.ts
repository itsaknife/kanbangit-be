import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';

import { RealtimeModule } from '../realtime/realtime.module.js';

import { CollaborationChangeInterceptor } from './interceptors/collaboration-change.interceptor.js';

import { CollaborationAccess } from './services/collaboration-access.service.js';

import { WorklogsService } from '../worklogs/services/worklogs.service.js';

import { WorklogsController } from '../worklogs/controllers/worklogs.controller.js';

import { CommentsService } from '../comments/services/comments.service.js';

import { CommentsController } from '../comments/controllers/comments.controller.js';

@Module({
  imports: [AuthModule, RealtimeModule],
  controllers: [WorklogsController, CommentsController],
  providers: [
    CollaborationAccess,
    WorklogsService,
    CommentsService,
    CollaborationChangeInterceptor,
  ],
})
export class CollaborationModule {}
