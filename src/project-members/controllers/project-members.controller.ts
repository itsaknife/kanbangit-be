import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../../common/decorators/current-user.decorator.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User } from '../../generated/prisma/client.js';

import {
  AcceptProjectInvitationDto,
  AddProjectMemberDto,
  InviteProjectMemberDto,
  SearchProjectUsersDto,
} from '../dto/project-members.dto.js';

import { ProjectMembersService } from '../services/project-members.service.js';

@Controller('users')
@UseGuards(JwtAuthGuard)
export class ProjectUsersSearchController {
  constructor(private readonly members: ProjectMembersService) {}

  @Get('search')
  search(@CurrentUser() user: User, @Query() query: SearchProjectUsersDto) {
    return this.members.searchUsers(user, query.projectId, query.q);
  }
}

@Controller('projects/:projectId')
@UseGuards(JwtAuthGuard)
export class ProjectMembersController {
  constructor(private readonly members: ProjectMembersService) {}

  @Post('members')
  add(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() dto: AddProjectMemberDto,
  ) {
    return this.members.addMember(user, projectId, dto.userId);
  }

  // Register the literal route before :memberId.
  @Delete('members/me')
  leave(@CurrentUser() user: User, @Param('projectId', ParseUUIDPipe) projectId: string) {
    return this.members.removeMember(user, projectId);
  }

  @Delete('members/:memberId')
  remove(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ) {
    return this.members.removeMember(user, projectId, memberId);
  }

  @Get('invitations')
  list(@CurrentUser() user: User, @Param('projectId', ParseUUIDPipe) projectId: string) {
    return this.members.listInvitations(user, projectId);
  }

  @Post('invitations')
  invite(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() dto: InviteProjectMemberDto,
  ) {
    return this.members.invite(user, projectId, dto.email);
  }

  @Post('invitations/:invitationId/accept')
  accept(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
    @Body() dto: AcceptProjectInvitationDto,
  ) {
    return this.members.accept(user, projectId, invitationId, dto.token);
  }

  @Post('invitations/:invitationId/resend')
  resend(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
  ) {
    return this.members.resend(user, projectId, invitationId);
  }

  @Delete('invitations/:invitationId')
  revoke(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
  ) {
    return this.members.revoke(user, projectId, invitationId);
  }
}
