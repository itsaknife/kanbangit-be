import { Module } from '@nestjs/common';

import { AccessModule } from '../access/access.module.js';

import { AuthModule } from '../auth/auth.module.js';

import { PrismaModule } from '../prisma/prisma.module.js';

import { TeamsController } from './controllers/teams.controller.js';

import { TeamsService } from './services/teams.service.js';

@Module({
  imports: [PrismaModule, AuthModule, AccessModule],
  controllers: [TeamsController],
  providers: [TeamsService],
})
export class TeamsModule {}
