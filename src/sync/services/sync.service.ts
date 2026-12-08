import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';

import { AccessService } from '../../access/services/access.service.js';

import type { Prisma, User } from '../../generated/prisma/client.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

import { randomUUID } from 'node:crypto';

import { toIssueDto } from '../../issues/utils/issue.mapper.js';

import { estimateTotals } from '../../issues/utils/issue.rules.js';

@Injectable()
export class SyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async info(user: User, repoId: string, issueId: string) {
    const { member, connected } = await this.access.requireMember(user, repoId);
    if (connected.providerType !== 'GITHUB')
      throw new BadRequestException('Project local không có GitHub Sync');
    const issue = await this.prisma.issue.findFirst({
      where: { id: issueId, repoId, deletedAt: null },
    });
    if (!issue) throw new NotFoundException('Không tìm thấy issue trong repository');
    const job = await this.prisma.syncJob.findFirst({
      where: { issueId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return {
      issueId,
      issueCode: issue.issueCode,
      syncStatus: issue.syncStatus,
      lastSyncedAt: issue.lastSyncedAt?.toISOString() ?? null,
      retryCount: job?.retryCount ?? 0,
      lastError: job?.lastError ?? null,
      nextRetryAt: job?.nextRetryAt?.toISOString() ?? null,
      jobStatus: job?.status ?? null,
      githubSyncEnabled: connected.githubSyncEnabled,
      canRetry: member.role === 'OWNER' && connected.githubSyncEnabled !== false,
    };
  }

  async queue(user: User, repoId: string, page: number, limit: number) {
    const { connected } = await this.access.requireConnectedOwner(user, repoId);
    if (connected.providerType !== 'GITHUB')
      throw new BadRequestException('Project local không có GitHub Sync');
    const where: Prisma.IssueWhereInput = {
      repoId,
      deletedAt: null,
      syncStatus: { not: 'SYNCED' },
    };
    const [issues, total] = await Promise.all([
      this.prisma.issue.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
        include: { syncJobs: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } },
      }),
      this.prisma.issue.count({ where }),
    ]);
    return {
      data: issues.map((issue) => {
        const job = issue.syncJobs[0];
        return {
          issueId: issue.id,
          issueCode: issue.issueCode,
          title: issue.title,
          syncStatus: issue.syncStatus,
          retryCount: job?.retryCount ?? 0,
          lastError: job?.lastError ?? null,
          lastSyncedAt: issue.lastSyncedAt?.toISOString() ?? null,
          nextRetryAt: job?.nextRetryAt?.toISOString() ?? null,
          jobStatus: job?.status ?? null,
        };
      }),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      githubSyncEnabled: connected.githubSyncEnabled,
    };
  }

  async retry(user: User, repoId: string, issueId?: string) {
    const { connected } = await this.access.requireConnectedOwner(user, repoId);
    if (connected.providerType !== 'GITHUB')
      throw new BadRequestException('Project local không có GitHub Sync');
    const rows = await this.access.ownerTransaction(user, repoId, async (tx) => {
      const project = await tx.repository.findUniqueOrThrow({ where: { id: repoId } });
      if (project.githubSyncEnabled === false)
        throw new BadRequestException('GitHub Sync đang tạm dừng');
      const issues = await tx.issue.findMany({
        where: {
          repoId,
          deletedAt: null,
          ...(issueId ? { id: issueId } : { syncStatus: 'NEEDS_ATTENTION' }),
        },
      });
      if (issueId && !issues.length)
        throw new NotFoundException('Không tìm thấy issue trong repository');
      const queued = [];
      for (const issue of issues) {
        // A repeated click must not restart an in-flight request or bypass its retry wait.
        if (issue.syncStatus !== 'NEEDS_ATTENTION') continue;
        const active = await tx.syncJob.findFirst({
          where: { issueId: issue.id, status: { in: ['PENDING', 'PROCESSING', 'RETRY_WAIT'] } },
        });
        if (active) continue;
        await tx.syncJob.create({
          data: {
            repositoryId: repoId,
            issueId: issue.id,
            operation: issue.githubId === null ? 'CREATE' : 'UPDATE',
            idempotencyKey: `retry:${randomUUID()}`,
          },
        });
        queued.push(
          await tx.issue.update({
            where: { id: issue.id },
            data: { syncStatus: 'PENDING_SYNC', syncVersion: { increment: 1 } },
          }),
        );
      }
      return queued;
    });
    if (rows.length) {
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Repository" WHERE id=${repoId} FOR UPDATE`;
        const graph = await tx.issue.findMany({
          where: { repoId, deletedAt: null },
          select: { id: true, parentId: true, estimateMinutes: true },
        });
        const visible = await tx.issue.findMany({
          where: { repoId, id: { in: rows.map((row) => row.id) }, deletedAt: null },
        });
        visible.forEach((row) =>
          this.realtime.emitIssueUpdated(repoId, {
            ...toIssueDto(row),
            ...estimateTotals(graph, row.id),
          }),
        );
      });
    }
    return { queued: rows.length };
  }
}
