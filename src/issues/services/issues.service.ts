import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';

import { assistantActionContext } from '../../common/contexts/assistant-action-context.js';

import { randomUUID } from 'node:crypto';

import { allocateIssueCode } from '../../trackers/utils/trackers-service.utils.js';

import { AccessService } from '../../access/services/access.service.js';

import { EmbeddingService } from '../../ai/services/embedding.service.js';

import type { IssueDto } from '../../common/types/issue.dto.js';

import type { Issue, Prisma, Repository, User } from '../../generated/prisma/client.js';
import { IssueStatus } from '../../generated/prisma/client.js';

import { GithubService } from '../../github/services/github.service.js';

import type { GithubIssue } from '../../github/types/github.types.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

import type { CreateIssueDto } from '../dto/create-issue.dto.js';
import { normalizeCreateIssue } from '../utils/normalize-create-issue.js';

import type { UpdateIssueDto } from '../dto/update-issue.dto.js';

import { toIssueDto, toIssueFields } from '../utils/issue.mapper.js';

import {
  descendantIds,
  estimateTotals,
  githubStateForStatus,
  statusFromGithub,
  canUpdateIssueProgress,
  validateHierarchy,
  validatePlanning,
} from '../utils/issue.rules.js';

import type { IssueListQuery } from '../dto/issue-list.dto.js';

import { localIdFromBody } from '../../sync/utils/sync.rules.js';

import { NotificationsService } from '../../notifications/services/notifications.service.js';

@Injectable()
export class IssuesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly github: GithubService,
    private readonly access: AccessService,
    private readonly realtime: RealtimeGateway,
    private readonly embeddings: EmbeddingService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  async list(user: User, repoId: string, input?: string | IssueListQuery) {
    await this.access.requireMember(user, repoId);
    const query: IssueListQuery = typeof input === 'string' ? { search: input } : (input ?? {});
    const search = query.search?.trim();
    const issueCode = query.issueCode?.trim();
    const title = query.title?.trim();
    const where: Prisma.IssueWhereInput = {
      repoId,
      deletedAt: null,
      ...(query.status && { status: query.status }),
      ...(query.priority && { priority: query.priority }),
      ...(query.trackerId && { trackerId: query.trackerId }),
      ...(query.assigneeId && { assigneeId: query.assigneeId }),
      ...(query.teamId && { teamId: query.teamId }),
      ...(query.parentId && { parentId: query.parentId }),
      ...(query.label && { labels: { array_contains: [{ name: query.label }] } }),
      ...(issueCode && { issueCode: { equals: issueCode, mode: 'insensitive' } }),
      ...(title && { title: { contains: title, mode: 'insensitive' } }),
      ...(search && {
        OR: [
          { issueCode: { contains: search, mode: 'insensitive' } },
          { title: { contains: search, mode: 'insensitive' } },
          { body: { contains: search, mode: 'insensitive' } },
          ...(/^#?\d+$/.test(search) && Number(search.replace(/^#/, '')) <= 2147483647
            ? [{ number: Number(search.replace(/^#/, '')) }]
            : []),
        ],
      }),
    };
    const sortBy = query.sortBy ?? 'priority';
    const orderBy: Prisma.IssueOrderByWithRelationInput[] = [
      { [sortBy]: query.sortOrder ?? 'desc' },
      ...(sortBy !== 'createdAt' ? [{ createdAt: 'desc' as const }] : []),
      { id: 'asc' },
    ];
    const graph = await this.prisma.issue.findMany({
      where: { repoId, deletedAt: null },
      select: { id: true, parentId: true, estimateMinutes: true },
    });
    const rows = await this.prisma.issue.findMany({
      where,
      orderBy,
      ...(query.page || query.limit
        ? { skip: ((query.page ?? 1) - 1) * (query.limit ?? 20), take: query.limit ?? 20 }
        : {}),
    });
    const data = rows.map((issue) => ({
      ...toIssueDto(issue),
      ...estimateTotals(graph, issue.id),
    }));
    if (!query.page && !query.limit) return data;
    const total = await this.prisma.issue.count({ where });
    return {
      data,
      pagination: {
        page: query.page ?? 1,
        limit: query.limit ?? 20,
        total,
        totalPages: Math.ceil(total / (query.limit ?? 20)),
      },
    };
  }

  async get(user: User, repoId: string, id: string | number): Promise<IssueDto> {
    await this.access.requireMember(user, repoId);
    const issue = await this.find(this.prisma, repoId, id);
    const nodes = await this.prisma.issue.findMany({
      where: { repoId, deletedAt: null },
      select: { id: true, parentId: true, estimateMinutes: true },
    });
    return { ...toIssueDto(issue), ...estimateTotals(nodes, issue.id) };
  }

  private async transaction<T>(
    user: User,
    repoId: string,
    fn: (tx: Prisma.TransactionClient, memberId: string) => Promise<T>,
  ) {
    await this.access.requireMember(user, repoId);
    return this.prisma.$transaction(
      async (tx) => {
        // Serialize hierarchy edits, code allocation and membership changes within a repository.
        await tx.$queryRaw`SELECT id FROM "Repository" WHERE id=${repoId} FOR UPDATE`;
        const member = await tx.repositoryMember.findUnique({
          where: {
            repositoryId_userId: { repositoryId: repoId, userId: user.id },
          },
        });
        if (!member?.isActive || member.userId !== user.id)
          throw new ForbiddenException('Membership không còn hoạt động');
        const action = assistantActionContext.getStore();
        if (action) {
          const project = await tx.repository.findUnique({
            where: { id: repoId },
            select: { aiAssistantEnabled: true },
          });
          if (project?.aiAssistantEnabled === false)
            throw new ForbiddenException('Assistant disabled');
        }
        if (action && (action.userId !== user.id || action.projectId !== repoId))
          throw new ForbiddenException();
        if (action?.issueId) {
          const current = await tx.issue.findFirst({
            where: { id: action.issueId, repoId, deletedAt: null },
            select: { updatedAt: true },
          });
          if (!current || current.updatedAt.toISOString() !== action.expectedUpdatedAt)
            throw new ConflictException('Issue changed since preview; prepare a new action');
        }
        // Match conversation deletion's conversation -> action lock order.
        if (action)
          await tx.$queryRaw`SELECT c.id FROM "AssistantConversation" c JOIN "AssistantAction" a ON a."conversationId"=c.id WHERE a.id=${action.id} FOR KEY SHARE OF c`;
        const result = await fn(tx, member.id);
        if (action)
          await tx.$executeRaw`UPDATE "AssistantAction" SET state='SUCCEEDED',result=${JSON.stringify(result, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value))}::jsonb WHERE id=${action.id} AND state='RUNNING'`;
        if (action)
          await tx.$executeRaw`INSERT INTO "AssistantMessage"(id,"conversationId","requestId",role,text,state) SELECT ${randomUUID()},c.id,${action.id},'result',${String((result as { title?: string }).title ?? '')},'COMPLETE' FROM "AssistantAction" a JOIN "AssistantConversation" c ON c.id=a."conversationId" WHERE a.id=${action.id} ON CONFLICT DO NOTHING`;
        return result;
      },
      { timeout: 30000 },
    );
  }

  async create(user: User, repoId: string, dto: CreateIssueDto): Promise<IssueDto> {
    const normalized = normalizeCreateIssue(dto);
    dto = normalized;
    const issue = await this.transaction(user, repoId, async (tx, memberId) => {
      const id = randomUUID();
      const planning = this.planning(dto);
      validatePlanning(
        dto.startDate,
        planning.endDate?.toISOString().slice(0, 10),
        dto.estimateMinutes,
      );
      const nodes = await tx.issue.findMany({
        where: { repoId, deletedAt: null },
        select: { id: true, parentId: true, estimateMinutes: true },
      });
      validateHierarchy(nodes, id, dto.parentId ?? null);
      const assignee = await this.assignee(tx, repoId, dto.assigneeId, dto.assignees);
      await this.validateTeam(tx, repoId, dto.teamId);
      const title = dto.title;
      const status = normalized.status;
      const created = await tx.issue.create({
        data: {
          id,
          repoId,
          ...(await allocateIssueCode(tx, repoId, dto.trackerId)),
          title,
          priority: normalized.priority,
          body: dto.body ?? null,
          status,
          state: githubStateForStatus(status),
          ...planning,
          parentId: dto.parentId ?? null,
          teamId: dto.teamId ?? null,
          ...assignee,
          labels: (dto.labels ?? []).map((name) => ({ name, color: 'ededed' })),
          authorLogin: user.login,
          authorAvatar: user.customAvatarUrl ?? user.avatarUrl,
          syncStatus: 'PENDING_SYNC',
          closedAt: githubStateForStatus(status) === 'closed' ? new Date() : null,
        },
      });
      await tx.issueStatusHistory.create({
        data: { issueId: id, toStatus: status, changedById: memberId },
      });
      await this.queue(tx, created);
      await this.notifications?.notifyIssueChange(null, created, user.id, tx);
      return created;
    });
    const result = await this.get(user, repoId, issue.id);
    await this.publishGithub({ row: issue, created: true });
    this.embeddings.queueRepo(repoId);
    return result;
  }

  async update(
    user: User,
    repoId: string,
    id: string | number,
    dto: UpdateIssueDto,
  ): Promise<IssueDto> {
    const issue = await this.transaction(user, repoId, async (tx, memberId) => {
      const existing = await this.find(tx, repoId, id);
      if (dto.progress !== undefined && dto.progress !== existing.progress) {
        const member = await tx.repositoryMember.findUniqueOrThrow({ where: { id: memberId } });
        if (!canUpdateIssueProgress(member.role, member.id, existing.assigneeId))
          throw new ForbiddenException(
            'Only the project owner or issue assignee can update progress.',
          );
      }
      await this.validateTeam(tx, repoId, dto.teamId);
      if (dto.title !== undefined && (dto.title === null || !dto.title.trim()))
        throw new BadRequestException('Tiêu đề bắt buộc');
      if (dto.trackerId && dto.trackerId !== existing.trackerId) {
        if (
          !(await tx.tracker.findFirst({
            where: { id: dto.trackerId, repositoryId: repoId, isActive: true },
          }))
        )
          throw new BadRequestException({
            code: 'TRACKER_INACTIVE',
            message: 'Tracker không hoạt động hoặc không thuộc repository',
          });
      }
      const planning = this.planning(dto);
      validatePlanning(
        dto.startDate === undefined
          ? existing.startDate?.toISOString().slice(0, 10)
          : dto.startDate,
        planning.endDate === undefined
          ? existing.endDate?.toISOString().slice(0, 10)
          : planning.endDate?.toISOString().slice(0, 10),
        dto.estimateMinutes === undefined ? existing.estimateMinutes : dto.estimateMinutes,
      );
      if (dto.parentId !== undefined) {
        const nodes = await tx.issue.findMany({
          where: { repoId, deletedAt: null },
          select: { id: true, parentId: true, estimateMinutes: true },
        });
        validateHierarchy(nodes, existing.id, dto.parentId);
      }
      const assignment =
        dto.assigneeId && dto.assigneeId === existing.assigneeId && dto.assignees === undefined
          ? {}
          : dto.assigneeId !== undefined || dto.assignees !== undefined
            ? await this.assignee(tx, repoId, dto.assigneeId, dto.assignees)
            : {};
      const status = dto.status ?? existing.status;
      const state = githubStateForStatus(status);
      const compatibleChanged =
        (dto.title !== undefined && dto.title.trim() !== existing.title) ||
        (dto.body !== undefined && dto.body !== existing.body) ||
        (dto.labels !== undefined &&
          JSON.stringify(dto.labels) !==
            JSON.stringify(
              (existing.labels as Array<{ name: string }>).map((label) => label.name),
            )) ||
        ('assignees' in assignment &&
          JSON.stringify(assignment.assignees) !== JSON.stringify(existing.assignees)) ||
        (dto.parentId !== undefined && dto.parentId !== existing.parentId) ||
        state !== existing.state;
      const updated = await tx.issue.update({
        where: { id: existing.id },
        data: {
          ...planning,
          ...assignment,
          ...(dto.title !== undefined && { title: dto.title.trim() }),
          ...(dto.body !== undefined && { body: dto.body }),
          ...(dto.labels !== undefined && {
            labels: dto.labels.map((name) => ({ name, color: 'ededed' })),
          }),
          ...(dto.trackerId && { trackerId: dto.trackerId }),
          ...(dto.priority !== undefined && { priority: dto.priority }),
          progress: dto.progress ?? existing.progress,
          ...(dto.parentId !== undefined && { parentId: dto.parentId }),
          ...(dto.teamId !== undefined && { teamId: dto.teamId }),
          status,
          state,
          closedAt: state === 'closed' ? (existing.closedAt ?? new Date()) : null,
          ...(compatibleChanged && { syncStatus: 'PENDING_SYNC' }),
        },
      });
      if (status !== existing.status)
        await tx.issueStatusHistory.create({
          data: {
            issueId: existing.id,
            fromStatus: existing.status,
            toStatus: status,
            changedById: memberId,
          },
        });
      if (compatibleChanged) await this.queue(tx, updated);
      await this.notifications?.notifyIssueChange(existing, updated, user.id, tx);
      if (updated.title !== existing.title || updated.body !== existing.body)
        await tx.$executeRaw`UPDATE "Issue" SET embedding=NULL WHERE id=${existing.id}`;
      return updated;
    });
    const result = await this.get(user, repoId, issue.id);
    await this.publishGithub({ row: issue, created: false });
    this.embeddings.queueRepo(repoId);
    return result;
  }

  updateStatus(user: User, repoId: string, id: string | number, status: IssueStatus) {
    return this.update(user, repoId, id, { status });
  }
  setParent(user: User, repoId: string, id: string, parentId: string | null) {
    return this.update(user, repoId, id, { parentId });
  }
  async subIssues(user: User, repoId: string, id: string) {
    await this.get(user, repoId, id);
    const result = await this.list(user, repoId, { parentId: id });
    return result;
  }

  async cascadeClose(user: User, repoId: string, id: string) {
    await this.access.requireConnectedOwner(user, repoId);
    const rows = await this.transaction(user, repoId, async (tx, memberId) => {
      const role = await tx.repositoryMember.findUniqueOrThrow({ where: { id: memberId } });
      if (role.role !== 'OWNER') throw new ForbiddenException('Chỉ Owner được cascade close');
      const issue = await this.find(tx, repoId, id);
      const nodes = await tx.issue.findMany({
        where: { repoId, deletedAt: null },
        select: { id: true, parentId: true, estimateMinutes: true },
      });
      const ids = [issue.id, ...descendantIds(nodes, issue.id)];
      await tx.worklog.deleteMany({ where: { issueId: { in: ids } } });
      const updated: Issue[] = [];
      for (const target of await tx.issue.findMany({
        where: { id: { in: ids }, repoId, deletedAt: null },
      })) {
        const row = await tx.issue.update({
          where: { id: target.id },
          data: {
            status: 'closed',
            state: 'closed',
            progress: target.progress,
            closedAt: target.closedAt ?? new Date(),
            syncStatus: target.state !== 'closed' ? 'PENDING_SYNC' : target.syncStatus,
          },
        });
        if (target.status !== 'closed')
          await tx.issueStatusHistory.create({
            data: {
              issueId: target.id,
              fromStatus: target.status,
              toStatus: 'closed',
              changedById: memberId,
            },
          });
        if (target.state !== 'closed') await this.queue(tx, row);
        await this.notifications?.notifyIssueChange(target, row, user.id, tx);
        updated.push(row);
      }
      return updated;
    });
    for (const row of rows) await this.publishGithub({ row, created: false });
    return {
      data: rows.map((row) => ({ ...toIssueDto(row), ...estimateTotals(rows, row.id) })),
      message: 'Đã đóng issue và toàn bộ sub-issue',
    };
  }

  async backfill(
    user: User,
    repository: Pick<Repository, 'id' | 'owner' | 'name' | 'providerType'>,
  ) {
    if (repository.providerType !== 'GITHUB' || !repository.owner)
      throw new BadRequestException('Project local không có GitHub');
    const issues = await this.github.listIssues(user, repository.owner, repository.name);
    for (const gh of issues) await this.upsertGithub(repository.id, gh);
    this.embeddings.queueRepo(repository.id);
    return issues.length;
  }
  async applyWebhook(
    repoId: string,
    action: string,
    gh: GithubIssue,
    transaction?: Prisma.TransactionClient,
    actorId: string | null = null,
  ) {
    if (gh.pull_request) return;
    // GitHub deletion/transfer must not erase local issue history or its hierarchy.
    if (action === 'deleted' || action === 'transferred') {
      const db = transaction ?? this.prisma;
      const issue = await db.issue.findUnique({
        where: { repoId_number: { repoId, number: gh.number } },
      });
      if (
        issue &&
        !issue.deletedAt &&
        (!issue.githubUpdatedAt || new Date(gh.updated_at) >= issue.githubUpdatedAt)
      ) {
        const row = await db.issue.update({
          where: { id: issue.id },
          data: { syncStatus: 'NEEDS_ATTENTION' },
        });
        const result = { row, created: false };
        if (!transaction) await this.publishGithub(result);
        return result;
      }
      return;
    }
    return this.upsertGithub(repoId, gh, transaction, actorId, true);
  }
  private async upsertGithub(
    repoId: string,
    gh: GithubIssue,
    transaction?: Prisma.TransactionClient,
    actorId: string | null = null,
    notify = false,
  ) {
    const write = async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT id FROM "Repository" WHERE id=${repoId} FOR UPDATE`;
      let existing = await tx.issue.findUnique({
        where: { repoId_number: { repoId, number: gh.number } },
      });
      if (existing?.deletedAt) return null;
      // A CREATE webhook may arrive before the worker receives the POST response.
      // Bind it to the local issue, rather than importing a duplicate row/code.
      const localId = localIdFromBody(gh.body);
      if (!existing && localId) {
        const local = await tx.issue.findFirst({ where: { id: localId, repoId, githubId: null } });
        if (local?.deletedAt) return null;
        if (local)
          existing = await tx.issue.update({
            where: { id: local.id },
            data: {
              githubId: BigInt(gh.id),
              number: gh.number,
              htmlUrl: gh.html_url,
              githubCreatedAt: new Date(gh.created_at),
            },
          });
      }
      const fields = toIssueFields(gh);
      if (
        existing &&
        ((existing.githubUpdatedAt && existing.githubUpdatedAt >= fields.githubUpdatedAt) ||
          existing.syncStatus !== 'SYNCED')
      )
        return null;
      const status = statusFromGithub(
        existing?.status,
        existing?.state ?? null,
        fields.state,
      ) as IssueStatus;
      const assigned = fields.assignees[0]
        ? await tx.repositoryMember.findFirst({
            where: {
              repositoryId: repoId,
              login: { equals: fields.assignees[0].login, mode: 'insensitive' },
            },
          })
        : null;
      const row = existing
        ? await tx.issue.update({
            where: { id: existing.id },
            data: {
              ...fields,
              status,
              progress: existing.progress,
              assigneeId: assigned?.id ?? null,
              assignees: fields.assignees.slice(0, 1),
              lastSyncedAt: new Date(),
            },
          })
        : await tx.issue.create({
            data: {
              repoId,
              ...fields,
              status,
              ...(await allocateIssueCode(tx, repoId)),
              assigneeId: assigned?.id ?? null,
              assignees: fields.assignees.slice(0, 1),
              lastSyncedAt: new Date(),
            },
          });
      if (!existing || status !== existing.status)
        await tx.issueStatusHistory.create({
          data: {
            issueId: row.id,
            fromStatus: existing?.status,
            toStatus: status,
            source: 'GITHUB_WEBHOOK',
          },
        });
      if (existing && (existing.title !== row.title || existing.body !== row.body))
        await tx.$executeRaw`UPDATE "Issue" SET embedding=NULL WHERE id=${row.id}`;
      if (notify) await this.notifications?.notifyIssueChange(existing, row, actorId, tx);
      return { row, created: !existing };
    };
    const result = transaction
      ? await write(transaction)
      : await this.prisma.$transaction(write, { timeout: 30000 });
    if (!transaction) await this.publishGithub(result);
    return result;
  }

  async publishGithub(result: { row: Issue; created: boolean } | null | undefined) {
    if (!result || result.row.deletedAt) return;
    const repoId = result.row.repoId;
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Repository" WHERE id=${repoId} FOR UPDATE`;
      const row = await tx.issue.findFirst({
        where: { id: result.row.id, repoId, deletedAt: null },
      });
      if (!row) return;
      const graph = await tx.issue.findMany({
        where: { repoId, deletedAt: null },
        select: { id: true, parentId: true, estimateMinutes: true },
      });
      const dto = { ...toIssueDto(row), ...estimateTotals(graph, row.id) };
      if (result.created) this.realtime.emitIssueCreated(repoId, dto);
      else this.realtime.emitIssueUpdated(repoId, dto);
    });
    this.embeddings.queueRepo(repoId);
  }

  private planning(dto: UpdateIssueDto) {
    const end =
      dto.endDate !== undefined
        ? dto.endDate
        : dto.dueDate !== undefined
          ? (dto.dueDate?.slice(0, 10) ?? null)
          : undefined;
    validatePlanning(dto.startDate, end, dto.estimateMinutes);
    return {
      ...(dto.startDate !== undefined && {
        startDate: dto.startDate ? new Date(`${dto.startDate}T00:00:00Z`) : null,
      }),
      ...(end !== undefined && {
        endDate: end ? new Date(`${end}T00:00:00Z`) : null,
        dueDate: end ? new Date(`${end}T00:00:00Z`) : null,
      }),
      ...(dto.estimateMinutes !== undefined && { estimateMinutes: dto.estimateMinutes }),
    };
  }
  private async validateTeam(
    tx: Prisma.TransactionClient,
    repoId: string,
    teamId: string | null | undefined,
  ) {
    if (teamId === undefined || teamId === null) return;
    if (!(await tx.team.findFirst({ where: { id: teamId, repositoryId: repoId } })))
      throw new BadRequestException('Team phải thuộc cùng Project với Issue');
  }

  private async assignee(
    tx: Prisma.TransactionClient,
    repoId: string,
    id?: string | null,
    logins?: string[],
  ) {
    if (logins && logins.length > 1)
      throw new BadRequestException('Issue chỉ được có một assignee');
    if (id === null || (id === undefined && !logins?.length))
      return { assigneeId: null, assignees: [] };
    const member = await tx.repositoryMember.findFirst({
      where: {
        repositoryId: repoId,
        isActive: true,
        ...(id ? { id } : { login: { equals: logins?.[0], mode: 'insensitive' } }),
      },
    });
    if (!member)
      throw new BadRequestException('Assignee phải là thành viên hoạt động cùng repository');
    return {
      assigneeId: member.id,
      assignees: [{ login: member.login, avatarUrl: member.avatarUrl ?? '' }],
    };
  }
  private async queue(tx: Prisma.TransactionClient, issue: Issue) {
    const project = await tx.repository.findUniqueOrThrow({ where: { id: issue.repoId } });
    if (project.providerType === 'KANBANGIT') {
      await tx.issue.update({ where: { id: issue.id }, data: { syncStatus: 'SYNCED' } });
      return;
    }
    await tx.issue.update({ where: { id: issue.id }, data: { syncVersion: { increment: 1 } } });
    if (
      await tx.syncJob.findFirst({
        where: { issueId: issue.id, status: { in: ['PENDING', 'PROCESSING', 'RETRY_WAIT'] } },
      })
    )
      return;
    await tx.syncJob.create({
      data: {
        repositoryId: issue.repoId,
        issueId: issue.id,
        operation: issue.githubId === null ? 'CREATE' : 'UPDATE',
        idempotencyKey: `issue:${issue.id}:${randomUUID()}`,
      },
    });
  }
  private async find(
    tx: Pick<Prisma.TransactionClient, 'issue'>,
    repoId: string,
    id: string | number,
  ) {
    const issue =
      typeof id === 'number'
        ? await tx.issue.findUnique({ where: { repoId_number: { repoId, number: id } } })
        : await tx.issue.findFirst({ where: { id, repoId } });
    if (!issue || issue.deletedAt)
      throw new NotFoundException('Không tìm thấy issue trong repository');
    return issue;
  }
}
