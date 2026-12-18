import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

import { AccessService } from '../../access/services/access.service.js';

import type { Repository, User } from '../../generated/prisma/client.js';

import { GithubService } from '../../github/services/github.service.js';

import { IssuesService } from '../../issues/services/issues.service.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { DEFAULT_TRACKERS } from '../constants/default-trackers.constants.js';

import type { CreateRepositoryDto } from '../dto/create-repository.dto.js';

import { MembersService } from './members.service.js';

import { isDeletedAccount } from '../../auth/utils/deleted-account.js';

@Injectable()
export class RepositoriesService {
  async setIssueDeletePermissions(
    user: User,
    repoId: string,
    changes: { memberId: string; canDeleteIssues: boolean }[],
  ) {
    if (
      !Array.isArray(changes) ||
      !changes.length ||
      changes.length > 500 ||
      changes.some(
        (change) =>
          !change ||
          typeof change.memberId !== 'string' ||
          typeof change.canDeleteIssues !== 'boolean',
      ) ||
      new Set(changes.map((change) => change.memberId)).size !== changes.length
    )
      throw new BadRequestException('Invalid permission changes');
    await this.access.ownerTransaction(user, repoId, async (tx) => {
      const members = await tx.repositoryMember.findMany({
        where: {
          id: { in: changes.map((change) => change.memberId) },
          repositoryId: repoId,
          role: 'MEMBER',
          isActive: true,
          userId: { not: null },
        },
        select: { id: true },
      });
      if (members.length !== changes.length)
        throw new BadRequestException(
          'Danh sách thành viên đã thay đổi; chỉ cấp quyền cho Member đang hoạt động trong Project',
        );
      for (const enabled of [true, false]) {
        const ids = changes
          .filter((change) => change.canDeleteIssues === enabled)
          .map((change) => change.memberId);
        if (ids.length)
          await tx.repositoryMember.updateMany({
            where: { repositoryId: repoId, id: { in: ids } },
            data: { canDeleteIssues: enabled },
          });
      }
    });
    this.members.permissionsChanged(repoId);
    return this.members.list(repoId);
  }
  async setIssueDeletePermission(user: User, repoId: string, memberId: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new BadRequestException('Invalid permission');
    await this.access.ownerTransaction(user, repoId, async (tx) => {
      const member = await tx.repositoryMember.findFirst({
        where: {
          id: memberId,
          repositoryId: repoId,
          isActive: true,
          role: 'MEMBER',
          userId: { not: null },
        },
      });
      if (!member)
        throw new BadRequestException(
          'Chỉ cấp quyền cho Member đang hoạt động, đã liên kết tài khoản trong Project',
        );
      await tx.repositoryMember.update({
        where: { id: memberId },
        data: { canDeleteIssues: enabled },
      });
    });
    this.members.permissionsChanged(repoId);
    return this.members.list(repoId);
  }
  async setGithubSync(user: User, repoId: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new BadRequestException('Invalid sync setting');
    await this.access.ownerTransaction(user, repoId, async (tx) => {
      const project = await tx.repository.findUniqueOrThrow({ where: { id: repoId } });
      if (project.providerType !== 'GITHUB')
        throw new BadRequestException('Project local không có GitHub Sync');
      await tx.repository.update({ where: { id: repoId }, data: { githubSyncEnabled: enabled } });
    });
    return this.get(user, repoId);
  }
  async rename(user: User, repoId: string, name: string) {
    await this.access.ownerTransaction(user, repoId, async (tx) => {
      await tx.repository.update({ where: { id: repoId }, data: { displayName: name.trim() } });
    });
    return this.get(user, repoId);
  }
  async removeProject(user: User, repoId: string, confirmation: string) {
    await this.access.ownerTransaction(user, repoId, async (tx) => {
      const project = await tx.repository.findUniqueOrThrow({ where: { id: repoId } });
      if (confirmation !== (project.displayName ?? project.fullName))
        throw new BadRequestException('Tên xác nhận không khớp với Project');
      // Break self references before deleting descendants and their dependent records.
      await tx.issue.updateMany({ where: { repoId }, data: { parentId: null } });
      await tx.issue.deleteMany({ where: { repoId } });
      await tx.repository.delete({ where: { id: repoId } });
    });
    return { id: repoId };
  }
  constructor(
    private readonly prisma: PrismaService,
    private readonly github: GithubService,
    private readonly access: AccessService,
    private readonly issues: IssuesService,
    private readonly members: MembersService,
  ) {}
  async list(user: User) {
    const repos = await this.prisma.repository.findMany({
      where: { members: { some: { userId: user.id, isActive: true } } },
      orderBy: { connectedAt: 'desc' },
    });
    return Promise.all(repos.map((repo) => this.get(user, repo.id)));
  }
  async available(user: User) {
    const repos = (await this.github.listRepos(user, true)).filter(
      (repo) => repo.ownerType === 'User' && repo.canManage,
    );
    const existing = await this.prisma.repository.findMany({
      where: { githubId: { in: repos.map((repo) => BigInt(repo.id)) } },
      select: { githubId: true },
    });
    const ids = new Set(existing.map((repo) => repo.githubId?.toString()));
    return repos
      .filter((repo) => !ids.has(String(repo.id)))
      .map(({ id, ...repo }) => ({ ...repo, githubId: String(id) }));
  }
  async get(user: User, repoId: string) {
    const { connected, member } = await this.access.requireMember(user, repoId);
    const openIssuesCount = await this.prisma.issue.count({
      where: { repoId, state: 'open', deletedAt: null },
    });
    return {
      id: connected.id,
      githubId: connected.githubId?.toString() ?? null,
      providerType: connected.providerType,
      githubSyncEnabled: connected.githubSyncEnabled,
      aiDuplicateDetectionEnabled: connected.aiDuplicateDetectionEnabled,
      aiAssistantEnabled: connected.aiAssistantEnabled,
      name: connected.name,
      displayName: connected.displayName ?? connected.fullName,
      owner: connected.owner,
      fullName: connected.fullName,
      description: connected.description,
      isPrivate: connected.isPrivate,
      isConnected: connected.importCompleted,
      openIssuesCount,
      canManage: member.role === 'OWNER',
      currentMemberId: member.id,
      canDeleteIssues: member.role === 'OWNER' || member.canDeleteIssues,
    };
  }
  async listAssignees(user: User, repoId: string) {
    await this.access.requireMember(user, repoId);
    return this.prisma.repositoryMember.findMany({
      where: { repositoryId: repoId, isActive: true },
      select: { id: true, login: true, avatarUrl: true },
    });
  }
  async import(user: User, githubId: string) {
    const github = (await this.github.listRepos(user, true)).find(
      (repo) => String(repo.id) === githubId,
    );
    if (!github)
      throw new BadRequestException('Repository GitHub không tồn tại hoặc không có quyền truy cập');
    if (!github.canManage)
      throw new ForbiddenException('Cần quyền quản trị GitHub để đăng ký webhook và import');
    if (github.ownerType === 'Organization')
      throw new BadRequestException('Chỉ hỗ trợ repository cá nhân');
    const existing = await this.prisma.repository.findUnique({
      where: { githubId: BigInt(githubId) },
    });
    if (existing) {
      await this.access.requireConnectedOwner(user, existing.id);
      return this.connect(user, existing.id);
    }
    const repository = await this.prisma.repository.create({
      data: {
        githubId: BigInt(githubId),
        name: github.name,
        owner: github.owner,
        fullName: github.fullName,
        description: github.description,
        isPrivate: github.isPrivate,
        connectedById: user.id,
        members: {
          create: {
            githubUserId: user.githubId,
            login: user.login,
            avatarUrl: user.avatarUrl,
            userId: user.id,
            role: 'OWNER',
            githubPermission: 'ADMIN',
          },
        },
        trackers: {
          create: DEFAULT_TRACKERS.map((tracker, displayOrder) => ({ ...tracker, displayOrder })),
        },
      },
    });
    return this.finishImport(user, repository);
  }
  async connect(user: User, repoId: string) {
    const { connected } = await this.access.requireConnectedOwner(user, repoId);
    if (connected.providerType !== 'GITHUB')
      throw new BadRequestException('Project local không đồng bộ GitHub');
    const github = (await this.github.listRepos(user, true)).find(
      (repo) => BigInt(repo.id) === connected.githubId,
    );
    if (!github?.canManage)
      throw new ForbiddenException('GitHub không cho phép quản lý webhook repository');
    return this.finishImport(user, connected);
  }
  private async finishImport(user: User, repository: Repository) {
    await this.members.sync(user, repository);
    await this.prisma.$transaction(async (tx) => {
      const trackers = await tx.tracker.findMany({ where: { repositoryId: repository.id } });
      for (const tracker of trackers)
        await tx.trackerPrefix.upsert({
          where: { repositoryId_prefix: { repositoryId: repository.id, prefix: tracker.prefix } },
          create: { repositoryId: repository.id, trackerId: tracker.id, prefix: tracker.prefix },
          update: {},
        });
    });
    await this.github.ensureLabels(user, repository.owner!, repository.name);
    const webhookId = await this.github.ensureWebhook(user, repository.owner!, repository.name);
    await this.prisma.repository.update({
      where: { id: repository.id },
      data: { webhookId: BigInt(webhookId) },
    });
    await this.issues.backfill(user, repository);
    await this.prisma.repository.update({
      where: { id: repository.id },
      data: { importCompleted: true },
    });
    return this.get(user, repository.id);
  }
  async create(user: User, dto: CreateRepositoryDto) {
    const repo = await this.github.createPersonalRepo(user, dto);
    try {
      return await this.import(user, String(repo.id));
    } catch {
      throw new BadGatewayException({
        statusCode: 502,
        code: 'REPOSITORY_IMPORT_FAILED',
        message: `GitHub đã tạo ${repo.fullName}. Hãy tải lại danh sách và import lại, không tạo repository lần nữa.`,
        githubId: String(repo.id),
      });
    }
  }
  async listMembers(user: User, repoId: string) {
    await this.access.requireMember(user, repoId);
    return this.members.list(repoId);
  }
  async syncMembers(user: User, repoId: string) {
    const { connected } = await this.access.requireConnectedOwner(user, repoId);
    if (connected.providerType !== 'GITHUB')
      throw new BadRequestException('Project local không đồng bộ GitHub');
    return this.members.sync(user, connected);
  }
  async transferOwner(user: User, repoId: string, memberId: string, confirmation: string) {
    // A GitHub Project's outbound worker uses connectedById as its GitHub credential owner.
    // Validate that the successor can actually keep syncing before switching that pointer.
    const { connected } = await this.access.requireConnectedOwner(user, repoId);
    let githubRepositoryToValidate: Pick<Repository, 'owner' | 'name' | 'githubId'> | null = null;
    if (connected.providerType === 'GITHUB' && connected.githubSyncEnabled) {
      const target = await this.prisma.repositoryMember.findFirst({
        where: {
          id: memberId,
          repositoryId: repoId,
          role: 'MEMBER',
          isActive: true,
          userId: { not: user.id },
        },
        include: { user: true },
      });
      if (!target?.user || isDeletedAccount(target.user))
        throw new BadRequestException(
          'Owner mới phải là Member đang hoạt động có tài khoản KanbanGit',
        );
      if (!connected.owner || connected.githubId === null)
        throw new BadRequestException(
          'Project GitHub thiếu thông tin repository để xác minh quyền',
        );
      try {
        await this.github.requireWrite(target.user, connected.owner, connected.name);
      } catch (error) {
        const status = (error as { status?: number })?.status;
        if (status === 401 || status === 403)
          throw new ForbiddenException(
            'Owner mới cần liên kết GitHub bằng tài khoản có quyền Write trên repository trước khi chuyển quyền',
          );
        throw error;
      }
      githubRepositoryToValidate = {
        owner: connected.owner,
        name: connected.name,
        githubId: connected.githubId,
      };
    }

    await this.access.ownerTransaction(user, repoId, async (tx) => {
      const project = await tx.repository.findUniqueOrThrow({ where: { id: repoId } });
      if (confirmation !== (project.displayName ?? project.fullName))
        throw new BadRequestException('Tên xác nhận không khớp với Project');
      if (
        githubRepositoryToValidate &&
        (project.owner !== githubRepositoryToValidate.owner ||
          project.name !== githubRepositoryToValidate.name ||
          project.githubId !== githubRepositoryToValidate.githubId)
      )
        throw new BadRequestException(
          'Repository GitHub vừa thay đổi; hãy tải lại và thử chuyển quyền lần nữa',
        );
      const target = await tx.repositoryMember.findFirst({
        where: {
          id: memberId,
          repositoryId: repoId,
          role: 'MEMBER',
          isActive: true,
          userId: { not: user.id },
        },
        include: { user: true },
      });
      if (!target?.user || target.userId === user.id || isDeletedAccount(target.user))
        throw new BadRequestException(
          'Owner mới phải là thành viên đang hoạt động và đã đăng nhập KanbanGit',
        );
      await tx.repositoryMember.updateMany({
        where: { repositoryId: repoId, role: 'OWNER' },
        data: { role: 'MEMBER', canDeleteIssues: false },
      });
      await tx.repositoryMember.update({ where: { id: target.id }, data: { role: 'OWNER' } });
      await tx.repository.update({
        where: { id: repoId },
        data: { connectedById: target.user.id },
      });
    });
    return { message: 'Đã chuyển quyền Owner' };
  }
}
