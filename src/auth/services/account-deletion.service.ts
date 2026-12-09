import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';

import { unlink } from 'node:fs/promises';

import { resolve } from 'node:path';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import type { User } from '../../generated/prisma/client.js';

import { deletedAccountLogin, isDeletedAccount } from '../utils/deleted-account.js';

import type { DeleteAccountDto } from '../dto/account-deletion.dto.js';

import { accountSessionEvents } from '../constants/account-session-events.constants.js';

@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);
  constructor(private readonly prisma: PrismaService) {}

  async plan(user: User) {
    const projects = await this.prisma.repository.findMany({
      where: { members: { some: { userId: user.id, role: 'OWNER', isActive: true } } },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        displayName: true,
        fullName: true,
        members: {
          where: { isActive: true, userId: { not: null } },
          select: {
            id: true,
            userId: true,
            login: true,
            user: { select: { id: true, login: true, displayName: true, name: true } },
          },
        },
      },
    });
    return projects.map((p) => ({
      id: p.id,
      name: p.displayName ?? p.fullName,
      successors: p.members
        .filter((m) => m.user && m.userId !== user.id && !isDeletedAccount(m.user))
        .map((m) => ({
          id: m.id,
          name: m.user?.displayName || m.user?.name || m.login,
        })),
    }));
  }

  async remove(user: User, input: DeleteAccountDto) {
    if (input.confirmation !== user.login) throw new BadRequestException('Tên xác nhận không khớp');
    const decisions = new Map(input.projects.map((p) => [p.projectId, p]));
    if (decisions.size !== input.projects.length) throw new BadRequestException('Project bị trùng');
    try {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id=${user.id} FOR UPDATE`;
          const current = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
          if (isDeletedAccount(current) || current.login !== input.confirmation)
            throw new ConflictException('Tài khoản đã thay đổi; hãy tải lại');
          // Same Project locks as ownerTransaction; serializable also detects membership phantoms.
          const projects = await tx.repository.findMany({
            where: {
              OR: [
                { connectedById: user.id },
                { members: { some: { userId: user.id, role: 'OWNER', isActive: true } } },
              ],
            },
            orderBy: { id: 'asc' },
          });
          const owned = new Set<string>();
          for (const project of projects) {
            await tx.$queryRaw`SELECT id FROM "Repository" WHERE id=${project.id} FOR UPDATE`;
            const membership = await tx.repositoryMember.findFirst({
              where: { repositoryId: project.id, userId: user.id, isActive: true, role: 'OWNER' },
            });
            if (membership) {
              owned.add(project.id);
              const decision = decisions.get(project.id);
              if (!decision) throw new BadRequestException('Cần xử lý tất cả Project đang sở hữu');
              if (decision.action === 'DELETE') {
                if (decision.projectName !== (project.displayName ?? project.fullName))
                  throw new BadRequestException('Tên xác nhận Project không khớp');
                await tx.issue.updateMany({
                  where: { repoId: project.id },
                  data: { parentId: null },
                });
                await tx.issue.deleteMany({ where: { repoId: project.id } });
                await tx.repository.delete({ where: { id: project.id } });
                continue;
              }
              const successor =
                decision.successorId &&
                (await tx.repositoryMember.findFirst({
                  where: {
                    id: decision.successorId,
                    repositoryId: project.id,
                    isActive: true,
                    userId: { not: null },
                  },
                  include: { user: true },
                }));
              if (
                !successor ||
                !successor.user ||
                successor.userId === user.id ||
                isDeletedAccount(successor.user)
              )
                throw new BadRequestException(
                  'Owner mới phải là Member khác đang hoạt động và có tài khoản',
                );
              await tx.repositoryMember.updateMany({
                where: { repositoryId: project.id, role: 'OWNER' },
                data: { role: 'MEMBER', canDeleteIssues: false },
              });
              await tx.repositoryMember.update({
                where: { id: successor.id },
                data: { role: 'OWNER' },
              });
              await tx.repository.update({
                where: { id: project.id },
                data: { connectedById: successor.user.id },
              });
            } else if (project.connectedById === user.id) {
              // A previous transfer may have left the old connector reference behind.
              const owner = await tx.repositoryMember.findFirst({
                where: {
                  repositoryId: project.id,
                  role: 'OWNER',
                  isActive: true,
                  userId: { not: user.id },
                },
                include: { user: true },
              });
              if (!owner?.user || isDeletedAccount(owner.user))
                throw new ConflictException('Project chưa có Owner hợp lệ');
              await tx.repository.update({
                where: { id: project.id },
                data: { connectedById: owner.user.id },
              });
            }
          }
          if ([...decisions.keys()].some((id) => !owned.has(id)))
            throw new BadRequestException(
              'Danh sách Project đã thay đổi hoặc không thuộc quyền sở hữu',
            );
          const members = await tx.repositoryMember.findMany({
            where: { userId: user.id },
            select: { id: true },
          });
          await tx.teamMember.deleteMany({
            where: { repositoryMemberId: { in: members.map((m) => m.id) } },
          });
          await tx.repositoryMember.updateMany({
            where: { userId: user.id },
            data: {
              userId: null,
              isActive: false,
              canDeleteIssues: false,
              role: 'MEMBER',
              login: 'Deleted user',
              avatarUrl: null,
            },
          });
          await tx.notification.deleteMany({ where: { userId: user.id } });
          await tx.notificationReceipt.deleteMany({ where: { userId: user.id } });
          await tx.notificationPreference.deleteMany({ where: { userId: user.id } });
          await tx.$executeRaw`DELETE FROM "AssistantHistoryPreference" WHERE "userId"=${user.id}`;
          await tx.$executeRaw`DELETE FROM "AssistantChatRequest" WHERE "userId"=${user.id}`;
          await tx.$executeRaw`DELETE FROM "AssistantConversation" WHERE "userId"=${user.id}`;
          await tx.$executeRaw`DELETE FROM "AssistantAction" WHERE "userId"=${user.id}`;
          await tx.authIdentity.deleteMany({ where: { userId: user.id } });
          // Tombstone preserves restrictive author FKs without retaining authentication/profile data.
          await tx.user.update({
            where: { id: user.id },
            data: {
              login: deletedAccountLogin(user.id),
              githubId: null,
              name: null,
              displayName: null,
              avatarUrl: '',
              customAvatarUrl: null,
              accessToken: null,
            },
          });
        },
        { isolationLevel: 'Serializable', timeout: 30000 },
      );
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'P2034')
        throw new ConflictException('Dữ liệu vừa thay đổi; hãy tải lại và xác nhận lần nữa');
      throw error;
    }
    try {
      accountSessionEvents.emit('deleted', user.id);
    } catch {
      this.logger.warn('Không thể ngắt toàn bộ socket sau khi xóa tài khoản');
    }
    // Only generated avatar filenames, and only when no other profile uses the asset.
    const avatar = /^\/avatars\/([a-f0-9-]{36}\.(?:png|jpg|webp))$/.exec(
      user.customAvatarUrl ?? '',
    );
    if (avatar) {
      try {
        if (!(await this.prisma.user.count({ where: { customAvatarUrl: user.customAvatarUrl } })))
          await unlink(resolve('uploads/avatars', avatar[1]));
      } catch {
        this.logger.warn('Avatar không còn gắn tài khoản; cần dọn file lưu trữ còn sót');
      }
    }
    return { deleted: true };
  }
}
