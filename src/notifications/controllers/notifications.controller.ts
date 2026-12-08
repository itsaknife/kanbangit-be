import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
  Body,
  Delete,
  BadRequestException,
  Query,
  ForbiddenException,
} from '@nestjs/common';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { CurrentUser } from '../../common/decorators/current-user.decorator.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User, Prisma } from '../../generated/prisma/client.js';

import { DeleteNotificationsDto } from '../dto/delete-notifications.dto.js';

@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(private readonly prisma: PrismaService) {}
  private async assertProjectMember(user: User, projectId?: string) {
    if (
      projectId &&
      !(await this.prisma.repositoryMember.findFirst({
        where: { repositoryId: projectId, userId: user.id, isActive: true },
        select: { id: true },
      }))
    )
      throw new ForbiddenException('Bạn không có quyền truy cập Project');
  }
  @Delete() async removeMany(@CurrentUser() user: User, @Body() dto: DeleteNotificationsDto) {
    if (dto.scope !== 'ALL' && dto.scope !== 'SELECTED')
      throw new BadRequestException('Phạm vi xóa không hợp lệ');
    if (dto.scope === 'SELECTED' && !dto.ids?.length)
      throw new BadRequestException('Cần chọn ít nhất một thông báo');
    if (dto.scope === 'ALL' && dto.ids !== undefined)
      throw new BadRequestException('Không gửi ids khi xóa tất cả');
    await this.assertProjectMember(user, dto.projectId);
    // Dismiss the in-app entry while preserving event deduplication and email delivery history.
    const result = await this.prisma.notification.updateMany({
      where: {
        userId: user.id,
        inApp: true,
        ...(dto.projectId ? { repositoryId: dto.projectId } : {}),
        ...(dto.scope === 'SELECTED' ? { id: { in: dto.ids } } : {}),
      },
      data: { inApp: false },
    });
    return { count: result.count };
  }
  @Delete(':id') async remove(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    const result = await this.prisma.notification.updateMany({
      where: { id, userId: user.id, inApp: true },
      data: { inApp: false },
    });
    if (!result.count) throw new NotFoundException('Không tìm thấy thông báo');
    return { id };
  }
  private async visibleWhere(
    user: User,
    projectId?: string,
  ): Promise<Prisma.NotificationWhereInput> {
    // Membership is rechecked so revoked access never leaks old issue titles.
    const memberships = await this.prisma.repositoryMember.findMany({
      where: { userId: user.id, isActive: true },
      select: { repositoryId: true },
    });
    const where: Prisma.NotificationWhereInput = {
      userId: user.id,
      inApp: true,
      repositoryId: {
        in: memberships
          .filter((m) => !projectId || m.repositoryId === projectId)
          .map((m) => m.repositoryId),
      },
      OR: [
        { type: { in: ['MENTION', 'PROJECT_MEMBER'] } },
        {
          issue: { is: { deletedAt: null, assignee: { is: { userId: user.id, isActive: true } } } },
        },
        {
          type: 'DEADLINE',
          issue: { is: { deletedAt: null, assigneeId: null } },
          OR: [{ eventKey: { contains: ':PREVIOUS_DAY:' } }, { eventKey: { contains: ':DUE:' } }],
        },
      ],
    };
    return where;
  }
  @Get('counts') async counts(@CurrentUser() user: User) {
    const where = await this.visibleWhere(user);
    const groups = await this.prisma.notification.groupBy({
      by: ['repositoryId'],
      where: { ...where, readAt: null },
      _count: { _all: true },
    });
    return Object.fromEntries(groups.map((row) => [row.repositoryId, row._count._all]));
  }
  @Get() async list(
    @CurrentUser() user: User,
    @Query('projectId', new ParseUUIDPipe({ optional: true })) projectId?: string,
  ) {
    const where = await this.visibleWhere(user, projectId);
    const [rows, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, take: 100 }),
      this.prisma.notification.count({ where: { ...where, readAt: null } }),
    ]);
    const issues = await this.prisma.issue.findMany({
      where: { id: { in: rows.flatMap((n) => (n.issueId ? [n.issueId] : [])) }, deletedAt: null },
      select: { id: true, issueCode: true, title: true },
    });
    return {
      data: rows.map((n) => ({ ...n, issue: issues.find((i) => i.id === n.issueId) ?? null })),
      unreadCount,
    };
  }
  @Patch(':id/read') async read(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    const result = await this.prisma.notification.updateMany({
      where: { id, userId: user.id },
      data: { readAt: new Date() },
    });
    if (!result.count) throw new NotFoundException('Không tìm thấy thông báo');
    return { id };
  }
  @Post('read-all') async readAll(
    @CurrentUser() user: User,
    @Query('projectId', new ParseUUIDPipe({ optional: true })) projectId?: string,
  ) {
    await this.assertProjectMember(user, projectId);
    await this.prisma.notification.updateMany({
      where: { userId: user.id, readAt: null, ...(projectId ? { repositoryId: projectId } : {}) },
      data: { readAt: new Date() },
    });
    return { success: true };
  }
}
