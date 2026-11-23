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
import { Transform } from 'class-transformer';
import { IsString, Length, Matches } from 'class-validator';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import type { User } from '../generated/prisma/client.js';
import { GithubInvitationsService } from './github-invitations.service.js';

export class InviteGithubMemberDto {
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 39)
  @Matches(/^[a-z\d](?:[a-z\d]|-(?=[a-z\d]))*$/i)
  username!: string;
}

export class GithubInvitationIdDto {
  @Matches(/^[1-9]\d{0,14}$/)
  invitationId!: string;
}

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
