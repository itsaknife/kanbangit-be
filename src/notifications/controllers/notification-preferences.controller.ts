import { NotificationPreferencesDto } from '../dto/notification-preferences-controller.dto.js';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  UseGuards,
} from '@nestjs/common';

import { CollaborationAccess } from '../../collaboration/services/collaboration-access.service.js';

import { CurrentUser } from '../../common/decorators/current-user.decorator.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User } from '../../generated/prisma/client.js';

import { preferenceDefaults } from '../constants/notification-rules.constants.js';

import { validRetentionDays } from '../utils/notification-retention.rules.js';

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
      return { ...preferenceDefaults, retentionDays: null, ...row, projectId };
    });
  }
  @Patch()
  update(
    @CurrentUser() user: User,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() body: NotificationPreferencesDto,
  ) {
    // Explicit picking also protects direct service callers outside the validation pipe.
    if (body.retentionDays !== undefined && !validRetentionDays(body.retentionDays))
      throw new BadRequestException('Thời gian lưu thông báo không hợp lệ');
    const data = {
      ...Object.fromEntries(
        Object.keys(preferenceDefaults)
          .filter((key) => typeof body[key as keyof NotificationPreferencesDto] === 'boolean')
          .map((key) => [key, body[key as keyof NotificationPreferencesDto]]),
      ),
      ...(body.retentionDays !== undefined ? { retentionDays: body.retentionDays } : {}),
    };
    return this.access.transaction(user, projectId, async (tx) => {
      const row = await tx.notificationPreference.upsert({
        where: { userId_repositoryId: { userId: user.id, repositoryId: projectId } },
        create: {
          userId: user.id,
          repositoryId: projectId,
          ...preferenceDefaults,
          retentionDays: null,
          ...data,
        },
        update: data,
      });
      return { ...row, projectId };
    });
  }
}
