import { ProjectsController, GithubProjectsController } from './projects.controller.js';
import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { GithubModule } from '../github/github.module.js';
import { IssuesModule } from '../issues/issues.module.js';
import { RepositoriesController } from './repositories.controller.js';
import { RepositoriesService } from './repositories.service.js';
import { MembersService } from './members.service.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { GithubInvitationsController } from './github-invitations.controller.js';
import { GithubInvitationsService } from './github-invitations.service.js';

@Module({
  imports: [AuthModule, AccessModule, GithubModule, IssuesModule, RealtimeModule],
  controllers: [
    RepositoriesController,
    ProjectsController,
    GithubProjectsController,
    GithubInvitationsController,
  ],
  providers: [RepositoriesService, MembersService, GithubInvitationsService],
})
export class RepositoriesModule {}
