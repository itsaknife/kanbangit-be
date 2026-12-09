import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';

import { RealtimeModule } from '../realtime/realtime.module.js';

import {
  ProjectMembersController,
  ProjectUsersSearchController,
} from './controllers/project-members.controller.js';

import { ProjectMembersService } from './services/project-members.service.js';

// Prisma, Config and Mail are supplied by their global application modules.
@Module({
  imports: [AuthModule, RealtimeModule],
  controllers: [ProjectMembersController, ProjectUsersSearchController],
  providers: [ProjectMembersService],
  exports: [ProjectMembersService],
})
export class ProjectMembersModule {}
