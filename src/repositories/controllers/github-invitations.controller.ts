import { InviteGithubMemberDto } from '../dto/github-invitations-controller.dto.js';
import { GithubInvitationIdDto } from '../dto/github-invitations-controller.dto.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../../common/decorators/current-user.decorator.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User } from '../../generated/prisma/client.js';

import { GithubInvitationsService } from '../services/github-invitations.service.js';

@Controller('projects/:projectId/github-invitations')
@UseGuards(JwtAuthGuard)
export class GithubInvitationsController {
  constructor(private readonly invitations: GithubInvitationsService) {}

  @Get()
  list(@CurrentUser() user: User, @Param('projectId', ParseUUIDPipe) id: string) {
    return this.invitations.list(user, id);
  }

  @Post()
  invite(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) id: string,
    @Body() dto: InviteGithubMemberDto,
  ) {
    return this.invitations.invite(user, id, dto.username);
  }

  @Delete(':invitationId')
  cancel(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) id: string,
    @Param() params: GithubInvitationIdDto,
  ) {
    return this.invitations.cancel(user, id, Number(params.invitationId));
  }
}
