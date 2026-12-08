import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../../common/decorators/current-user.decorator.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User } from '../../generated/prisma/client.js';

import { CreateTeamDto, ReplaceTeamMembersDto, UpdateTeamDto } from '../dto/team.dto.js';

import { TeamsService } from '../services/teams.service.js';

@Controller(['projects/:projectId/teams', 'repositories/:projectId/teams'])
@UseGuards(JwtAuthGuard)
export class TeamsController {
  constructor(private readonly teams: TeamsService) {}

  @Get()
  list(@CurrentUser() user: User, @Param('projectId', ParseUUIDPipe) projectId: string) {
    return this.teams.list(user, projectId);
  }

  @Post()
  create(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() dto: CreateTeamDto,
  ) {
    return this.teams.create(user, projectId, dto);
  }

  @Patch(':teamId')
  update(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Body() dto: UpdateTeamDto,
  ) {
    return this.teams.update(user, projectId, teamId, dto);
  }

  @Delete(':teamId')
  remove(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
  ) {
    return this.teams.remove(user, projectId, teamId);
  }

  @Put(':teamId/members')
  replaceMembers(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Body() dto: ReplaceTeamMembersDto,
  ) {
    return this.teams.replaceMembers(user, projectId, teamId, dto);
  }
}
