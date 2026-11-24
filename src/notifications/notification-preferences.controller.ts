import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, UseGuards } from '@nestjs/common';
import { IsBoolean, IsOptional } from 'class-validator';
import { CollaborationAccess } from '../collaboration/collaboration-access.service.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import type { User } from '../generated/prisma/client.js';
import { preferenceDefaults } from './notification.rules.js';

export class NotificationPreferencesDto {
  @IsOptional() @IsBoolean() assignment?: boolean;
  @IsOptional() @IsBoolean() mention?: boolean;
  @IsOptional() @IsBoolean() status?: boolean;
  @IsOptional() @IsBoolean() deadline?: boolean;
  @IsOptional() @IsBoolean() emailAssignment?: boolean;
  @IsOptional() @IsBoolean() emailMention?: boolean;
  @IsOptional() @IsBoolean() emailStatus?: boolean;
  @IsOptional() @IsBoolean() emailDeadline?: boolean;
}

@Controller('projects/:projectId/notification-preferences')
@UseGuards(JwtAuthGuard)
export class NotificationPreferencesController {
  constructor(private readonly access: CollaborationAccess) {}
  @Get()
  get(@CurrentUser() user: User, @Param('projectId', ParseUUIDPipe) projectId: string) {
    return this.access.transaction(user, projectId, async (tx) => {
      const row = await tx.notificationPreference.findUnique({
        where: { userId_repositoryId: { userId: user.id, repositoryId: projectId } },
      });
      return { ...preferenceDefaults, ...row, projectId };
    });
  }
  @Patch()
  update(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() body: NotificationPreferencesDto,
  ) {
    // Explicit picking also protects direct service callers outside the validation pipe.
    const data = Object.fromEntries(
      Object.keys(preferenceDefaults)
        .filter((key) => typeof body[key as keyof NotificationPreferencesDto] === 'boolean')
        .map((key) => [key, body[key as keyof NotificationPreferencesDto]]),
    );
    return this.access.transaction(user, projectId, async (tx) => {
      const row = await tx.notificationPreference.upsert({
        where: { userId_repositoryId: { userId: user.id, repositoryId: projectId } },
        create: { userId: user.id, repositoryId: projectId, ...preferenceDefaults, ...data },
        update: data,
      });
      return { ...row, projectId };
    });
  }
}
