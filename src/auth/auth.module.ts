import { Module } from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { JwtModule } from '@nestjs/jwt';

import type { Env } from '../config/types/env.types.js';

import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';

import { ProjectAuthController } from './controllers/project-auth.controller.js';

import { IdentityService } from './services/identity.service.js';

import { IdentitiesController } from './controllers/identities.controller.js';

import { SessionService } from './services/session.service.js';

import { AvatarFilesController, ProfileController } from './controllers/profile.controller.js';

import { AccountDeletionController } from './controllers/account-deletion.controller.js';

import { AccountDeletionService } from './services/account-deletion.service.js';

@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        secret: config.get('JWT_SECRET', { infer: true }),
        signOptions: { expiresIn: '7d' },
      }),
    }),
  ],
  controllers: [
    ProjectAuthController,
    IdentitiesController,
    ProfileController,
    AvatarFilesController,
    AccountDeletionController,
  ],
  providers: [IdentityService, SessionService, JwtAuthGuard, AccountDeletionService],
  exports: [SessionService, JwtAuthGuard],
})
export class AuthModule {}
