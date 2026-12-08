import { Module } from '@nestjs/common';

import { AccessModule } from '../access/access.module.js';

import { AuthModule } from '../auth/auth.module.js';

import { DashboardController } from './controllers/dashboard.controller.js';

import { DashboardService } from './services/dashboard.service.js';

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
