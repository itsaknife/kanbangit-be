import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  HttpException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Prisma, Repository, User } from '../generated/prisma/client.js';
import type { Env } from '../config/env.js';
import { MailService } from '../mail/mail.service.js';
import { invitationEmail } from '../mail/invitation-email.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';

const invitationSelect = {
  id: true,
  projectId: true,
  email: true,
  status: true,
  invitedById: true,
  expiresAt: true,
  acceptedById: true,
  acceptedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ProjectInvitationSelect;
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

@Injectable()
export class ProjectMembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
    private readonly realtime: RealtimeGateway,
  ) {}

  private transaction<T>(
    projectId: string,
    action: (tx: Prisma.TransactionClient, project: Repository) => Promise<T>,
  ) {
    return this.prisma.$transaction(
      async (tx) => {
        // Shared lock order with owner transfer, collaboration writes and GitHub membership sync.
        const rows = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "Repository" WHERE id=${projectId} FOR UPDATE`;
        if (!rows.length) throw new NotFoundException('Không tìm thấy Project');
        const project = await tx.repository.findUniqueOrThrow({ where: { id: projectId } });
        if (project.providerType !== 'KANBANGIT')
          throw new BadRequestException(
            'Quản lý thành viên và lời mời chỉ áp dụng cho Project KANBANGIT',
          );
        return action(tx, project);
      },
      { timeout: 30000 },
    );
  }

  private async owner(tx: Prisma.TransactionClient, user: User, projectId: string) {
    const member = await tx.repositoryMember.findUnique({
      where: { repositoryId_userId: { repositoryId: projectId, userId: user.id } },
    });
    if (!member?.isActive || member.role !== 'OWNER')
      throw new ForbiddenException(
        'Chỉ Owner đang hoạt động của Project được thực hiện thao tác này',
      );
  }

  private expire(tx: Prisma.TransactionClient, projectId: string) {
    return tx.projectInvitation.updateMany({
      where: { projectId, status: 'PENDING', expiresAt: { lte: new Date() } },
      data: { status: 'EXPIRED' },
    });
  }

  searchUsers(user: User, projectId: string, q: string) {
    return this.transaction(projectId, async (tx) => {
      await this.owner(tx, user, projectId);
      return tx.user.findMany({
        where: {
          memberships: { none: { repositoryId: projectId, isActive: true } },
          OR: [
            { login: { contains: q, mode: 'insensitive' } },
            { identities: { some: { email: { contains: q, mode: 'insensitive' } } } },
          ],
        },
        select: {
          id: true,
          login: true,
          displayName: true,
          name: true,
          avatarUrl: true,
          customAvatarUrl: true,
        },
        orderBy: [{ login: 'asc' }, { id: 'asc' }],
        take: 20,
      });
    });
  }

  private async activate(tx: Prisma.TransactionClient, projectId: string, userId: string) {
    const target = await tx.user.findUnique({ where: { id: userId } });
    if (!target) throw new NotFoundException('Không tìm thấy người dùng');
    const existing = await tx.repositoryMember.findUnique({
      where: { repositoryId_userId: { repositoryId: projectId, userId } },
    });
    if (existing?.isActive || existing?.role === 'OWNER')
      throw new ConflictException('Người dùng đã là thành viên của Project');
    // Reactivate the same row: worklogs, comments, issue attribution and history keep their IDs.
    return tx.repositoryMember.upsert({
      where: { repositoryId_userId: { repositoryId: projectId, userId } },
      create: {
        repositoryId: projectId,
        userId,
        login: target.login,
        avatarUrl: target.avatarUrl,
        role: 'MEMBER',
      },
      update: {
        isActive: true,
        role: 'MEMBER',
        canDeleteIssues: false,
        login: target.login,
        avatarUrl: target.avatarUrl,
      },
    });
  }

  addMember(user: User, projectId: string, userId: string) {
    return this.transaction(projectId, async (tx, project) => {
      await this.owner(tx, user, projectId);
      const member = await this.activate(tx, projectId, userId);
      await tx.notification.create({
        data: {
          userId,
          repositoryId: projectId,
          type: 'PROJECT_MEMBER',
          title: 'Đã thêm bạn vào Project',
          message: `Bạn đã được thêm vào Project ${project.name}.`,
        },
      });
      return { ...member, githubUserId: member.githubUserId?.toString() ?? null };
    });
  }

  async removeMember(user: User, projectId: string, memberId?: string) {
    const result = await this.transaction(projectId, async (tx) => {
      if (memberId) await this.owner(tx, user, projectId);
      const member = await tx.repositoryMember.findFirst({
        where: {
          repositoryId: projectId,
          ...(memberId ? { id: memberId } : { userId: user.id }),
          isActive: true,
        },
      });
      if (!member)
        throw new NotFoundException('Không tìm thấy thành viên đang hoạt động trong Project');
      if (member.role === 'OWNER')
        throw new ForbiddenException(
          'Owner phải chuyển quyền sở hữu trước khi bị gỡ hoặc rời Project',
        );
      await tx.repositoryMember.update({
        where: { id: member.id },
        data: { isActive: false, canDeleteIssues: false },
      });
      return { id: member.id, isActive: false };
    });
    await this.realtime.refreshRepoAccess(projectId);
    return result;
  }

  listInvitations(user: User, projectId: string) {
    return this.transaction(projectId, async (tx) => {
      await this.owner(tx, user, projectId);
      await this.expire(tx, projectId);
      return tx.projectInvitation.findMany({
        where: { projectId },
        select: invitationSelect,
        orderBy: { createdAt: 'desc' },
      });
    });
  }

  async invite(user: User, projectId: string, email: string) {
    const token = randomBytes(32).toString('hex');
    const { projectName, ...invitation } = await this.transaction(
      projectId,
      async (tx, project) => {
        await this.owner(tx, user, projectId);
        if (!this.mail.configured)
          throw new ServiceUnavailableException('Chưa cấu hình dịch vụ gửi email lời mời');
        await this.expire(tx, projectId);
        const member = await tx.repositoryMember.findFirst({
          where: {
            repositoryId: projectId,
            isActive: true,
            user: {
              identities: {
                some: { email: { equals: email, mode: 'insensitive' }, emailVerified: true },
              },
            },
          },
        });
        if (member)
          throw new ConflictException('Email thuộc về thành viên đang hoạt động trong Project');
        if (
          await tx.projectInvitation.findFirst({
            where: {
              projectId,
              status: 'PENDING',
              email: { equals: email, mode: 'insensitive' },
            },
          })
        )
          throw new ConflictException('Đã có lời mời đang chờ cho email này');
        const created = await tx.projectInvitation.create({
          data: {
            projectId,
            email,
            tokenHash: hashToken(token),
            invitedById: user.id,
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
          select: invitationSelect,
        });
        return { ...created, projectName: project.name };
      },
    );
    // No network request while holding the project lock. The fragment keeps tokens out of HTTP URL logs.
    const url = new URL(
      `/invitations/${projectId}/${invitation.id}`,
      this.config.get('FRONTEND_URL', { infer: true }),
    );
    url.hash = `token=${token}`;
    try {
      const message = invitationEmail({
        projectName,
        inviterName: user.displayName || user.name || user.login,
        url: url.href,
        expiresAt: invitation.expiresAt,
      });
      await this.mail.send(
        email,
        'Lời mời tham gia Project KanbanGit',
        message.text,
        `project-invitation:${invitation.id}`,
        message.html,
      );
    } catch {
      // Retain the audit row but invalidate a failed delivery. Never expose the raw token or transport error.
      await this.transaction(projectId, async (tx) =>
        tx.projectInvitation.updateMany({
          where: { id: invitation.id, projectId, status: 'PENDING' },
          data: { status: 'REVOKED' },
        }),
      );
      throw new ServiceUnavailableException(
        'Không thể gửi email lời mời; vui lòng tạo lời mời mới để thử lại',
      );
    }
    return invitation;
  }

  async resend(user: User, projectId: string, invitationId: string) {
    const token = randomBytes(32).toString('hex');
    const tokenHash = hashToken(token);
    const prepared = await this.transaction(projectId, async (tx, project) => {
      await this.owner(tx, user, projectId);
      if (!this.mail.configured)
        throw new ServiceUnavailableException('Chưa cấu hình dịch vụ gửi email lời mời');
      const previous = await tx.projectInvitation.findFirst({
        where: { id: invitationId, projectId },
      });
      if (!previous) throw new NotFoundException('Không tìm thấy lời mời');
      if (previous.status !== 'PENDING' || +previous.expiresAt <= Date.now())
        throw new ConflictException('Chỉ gửi lại lời mời đang chờ và chưa hết hạn');
      if (Date.now() - +previous.updatedAt < 60000)
        throw new HttpException('Vui lòng chờ 60 giây giữa các lần gửi lời mời', 429);
      const member = await tx.repositoryMember.findFirst({
        where: {
          repositoryId: projectId,
          isActive: true,
          user: {
            identities: {
              some: { email: { equals: previous.email, mode: 'insensitive' }, emailVerified: true },
            },
          },
        },
      });
      if (member)
        throw new ConflictException('Email thuộc về thành viên đang hoạt động trong Project');
      const invitation = await tx.projectInvitation.update({
        where: { id: previous.id },
        data: { tokenHash, expiresAt: new Date(Date.now() + 7 * 86400000), invitedById: user.id },
        select: invitationSelect,
      });
      return { previous, invitation, projectName: project.displayName ?? project.name };
    });
    const { invitation, previous, projectName } = prepared;
    const url = new URL(
      `/invitations/${projectId}/${invitation.id}`,
      this.config.get('FRONTEND_URL', { infer: true }),
    );
    url.hash = `token=${token}`;
    try {
      const message = invitationEmail({
        projectName,
        inviterName: user.displayName || user.name || user.login,
        url: url.href,
        expiresAt: invitation.expiresAt,
      });
      await this.mail.send(
        invitation.email,
        'Lời mời tham gia Project KanbanGit',
        message.text,
        `project-invitation:${invitation.id}:${tokenHash}`,
        message.html,
      );
    } catch {
      // Do not overwrite a later resend, revocation or acceptance while delivery was in flight.
      await this.transaction(projectId, async (tx) =>
        tx.projectInvitation.updateMany({
          where: { id: invitationId, projectId, status: 'PENDING', tokenHash },
          data: {
            tokenHash: previous.tokenHash,
            expiresAt: previous.expiresAt,
            updatedAt: previous.updatedAt,
            invitedById: previous.invitedById,
          },
        }),
      );
      throw new ServiceUnavailableException('Không thể gửi lại lời mời; vui lòng thử lại');
    }
    return invitation;
  }

  async accept(user: User, projectId: string, invitationId: string, token: string) {
    const result = await this.transaction(projectId, async (tx) => {
      await this.expire(tx, projectId);
      const invitation = await tx.projectInvitation.findFirst({
        where: { id: invitationId, projectId },
      });
      if (
        !invitation ||
        !/^[0-9a-f]{64}$/.test(token) ||
        !timingSafeEqual(
          Buffer.from(hashToken(token), 'hex'),
          Buffer.from(invitation.tokenHash, 'hex'),
        )
      )
        return { error: 'Token lời mời không hợp lệ' };
      if (invitation.status !== 'PENDING')
        return { error: 'Lời mời không còn ở trạng thái đang chờ' };
      const identity = await tx.authIdentity.findFirst({
        where: { userId: user.id, emailVerified: true, email: invitation.email },
      });
      if (!identity) return { forbidden: true };
      const member = await this.activate(tx, projectId, user.id);
      const updated = await tx.projectInvitation.updateMany({
        where: { id: invitationId, projectId, status: 'PENDING', expiresAt: { gt: new Date() } },
        data: { status: 'ACCEPTED', acceptedById: user.id, acceptedAt: new Date() },
      });
      if (updated.count !== 1)
        throw new ConflictException('Lời mời đã thay đổi hoặc hết hạn; vui lòng thử lại');
      return { member: { ...member, githubUserId: member.githubUserId?.toString() ?? null } };
    });
    // Throw after commit so observing an expired invitation persists EXPIRED.
    if ('forbidden' in result)
      throw new ForbiddenException(
        'Tài khoản phải có email đã xác minh khớp chính xác email được mời',
      );
    if ('error' in result) throw new BadRequestException(result.error);
    return result.member;
  }

  async revoke(user: User, projectId: string, invitationId: string) {
    const result = await this.transaction(projectId, async (tx) => {
      await this.owner(tx, user, projectId);
      await this.expire(tx, projectId);
      const invitation = await tx.projectInvitation.findFirst({
        where: { id: invitationId, projectId },
      });
      if (!invitation) return { error: 'Không tìm thấy lời mời', missing: true };
      if (invitation.status !== 'PENDING') return { error: 'Chỉ được thu hồi lời mời đang chờ' };
      return tx.projectInvitation.update({
        where: { id: invitation.id },
        data: { status: 'REVOKED' },
        select: invitationSelect,
      });
    });
    if ('error' in result) {
      if ('missing' in result) throw new NotFoundException(result.error);
      throw new ConflictException(result.error);
    }
    return result;
  }
}
