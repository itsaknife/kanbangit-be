import {
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../../common/decorators/current-user.decorator.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User } from '../../generated/prisma/client.js';

import { DashboardService } from '../services/dashboard.service.js';

import { DashboardQuery } from '../dto/dashboard-query.dto.js';

@Controller(['projects/:repoId/dashboard', 'repositories/:repoId/dashboard'])
@UseGuards(JwtAuthGuard)
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}
  @Get() getStats(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) id: string,
    @Query() query: DashboardQuery,
  ) {
    return this.dashboard.getStats(user, id, query);
  }
  @Get('owner') owner(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) id: string,
    @Query() query: DashboardQuery,
  ) {
    return this.dashboard.getStats(user, id, query, 'owner');
  }
  @Get('member') member(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) id: string,
    @Query() query: DashboardQuery,
  ) {
    return this.dashboard.getStats(user, id, query, 'member');
  }
  @Get('progress') async progress(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) id: string,
    @Query() query: DashboardQuery,
  ) {
    return (
      await this.dashboard.getStats(user, id, {
        ...query,
        progressPeriod: query.period ?? query.progressPeriod,
        progressFrom: query.from ?? query.progressFrom,
        progressTo: query.to ?? query.progressTo,
      })
    ).progress;
  }
  @Get('workload') async workload(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) id: string,
    @Query() query: DashboardQuery,
  ) {
    const data = await this.dashboard.getStats(user, id, query, 'owner');
    if (data.role !== 'OWNER') throw new ForbiddenException();
    return { members: data.workload, unassigned: data.unassigned };
  }
  @Get('time-tracking') async time(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) id: string,
    @Query() query: DashboardQuery,
  ) {
    return (await this.dashboard.getStats(user, id, query)).time;
  }
  @Get('logged-time-by-member') loggedTimeByMember(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) id: string,
    @Query() query: DashboardQuery,
  ) {
    return this.dashboard.getLoggedTimeByMember(user, id, query);
  }
  @Get('deadlines') async deadlines(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) id: string,
    @Query() query: DashboardQuery,
  ) {
    return (await this.dashboard.getStats(user, id, query)).deadlines;
  }
  @Get('trackers') async trackers(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) id: string,
    @Query() query: DashboardQuery,
  ) {
    const data = await this.dashboard.getStats(user, id, query, 'owner');
    if (data.role !== 'OWNER') throw new ForbiddenException();
    return data.trackers;
  }
}
