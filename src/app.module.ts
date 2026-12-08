import { AssistantModule } from './assistant/assistant.module.js';

import { Module } from '@nestjs/common';

import { ConfigModule } from '@nestjs/config';

import { APP_FILTER } from '@nestjs/core';

import { AiModule } from './ai/ai.module.js';

import { AuthModule } from './auth/auth.module.js';

import { GithubExceptionFilter } from './common/filters/github-exception.filter.js';

import { validateEnv } from './config/env.js';

import { DashboardModule } from './dashboard/dashboard.module.js';

import { HealthModule } from './health/health.module.js';

import { IssuesModule } from './issues/issues.module.js';

import { PrismaModule } from './prisma/prisma.module.js';

import { RealtimeModule } from './realtime/realtime.module.js';

import { RepositoriesModule } from './repositories/repositories.module.js';

import { WebhooksModule } from './webhooks/webhooks.module.js';

import { TrackersModule } from './trackers/trackers.module.js';

import { CollaborationModule } from './collaboration/collaboration.module.js';

import { SyncModule } from './sync/sync.module.js';

import { MailModule } from './mail/mail.module.js';

import { TeamsModule } from './teams/teams.module.js';

import { ProjectMembersModule } from './project-members/project-members.module.js';

import { NotificationsModule } from './notifications/notifications.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    PrismaModule,
    MailModule,
    NotificationsModule,
    TeamsModule,
    ProjectMembersModule,
    AuthModule,
    RepositoriesModule,
    IssuesModule,
    DashboardModule,
    AiModule,
    AssistantModule,
    RealtimeModule,
    WebhooksModule,
    HealthModule,
    TrackersModule,
    CollaborationModule,
    SyncModule,
  ],
  providers: [{ provide: APP_FILTER, useClass: GithubExceptionFilter }],
})
export class AppModule {}
