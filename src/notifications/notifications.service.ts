import { Injectable } from '@nestjs/common';
import type { Issue, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { enqueueNotification } from './notification.delivery.js';
import {
  deadlineStage,
  deadlineTerminal,
  unassignedDeadlineBroadcast,
  type NotificationType,
} from './notification.rules.js';

const statusNames = {
  todo: 'Cần làm',
  in_progress: 'Đang thực hiện',
  done: 'Hoàn thành',
  verified: 'Đã xác minh',
  closed: 'Đã đóng',
  reopen: 'Mở lại',
  rejected: 'Từ chối',
  paused: 'Tạm dừng',
  canceled: 'Đã hủy',
};
const groupNames = {
  ASSIGNMENT: 'Thay đổi phân công',
  MENTION: 'Bạn được nhắc đến',
  STATUS: 'Thay đổi trạng thái',
  DEADLINE: 'Nhắc hạn công việc',
};

@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  async notifyIssueChange(
    before: Issue | null,
    after: Issue,
    actorId: string | null,
    tx?: Prisma.TransactionClient,
  ) {
    if (!tx)
      return this.prisma.$transaction(async (client) => {
        await this.lock(client, after.repoId);
        await this.notifyIssueChange(before, after, actorId, client);
      });
    if (after.deletedAt) {
      await this.cancelIssueEmails(tx, after.id);
      return;
    }
    if (deadlineTerminal(after.status) || before?.endDate?.getTime() !== after.endDate?.getTime()) {
      await tx.notificationEmailOutbox.updateMany({
        where: {
          notification: { issueId: after.id, type: 'DEADLINE' },
          status: { in: ['PENDING', 'PROCESSING'] },
        },
        data: { status: 'CANCELED', leaseToken: null, leaseUntil: null },
      });
    }
    const version = `${after.updatedAt.toISOString()}:${after.syncVersion}`;
    if (before?.assigneeId !== after.assigneeId && (before || after.assigneeId)) {
      await this.notifyRecipients(
        tx,
        after,
        actorId,
        'ASSIGNMENT',
        `assignment:${after.id}:${version}:${before?.assigneeId ?? 'none'}:${after.assigneeId}`,
        `${after.issueCode}: Người được giao việc đã thay đổi${after.assigneeId ? '' : ' (chưa phân công)'}.`,
      );
    }
    if (before && before.status !== after.status) {
      await this.notifyRecipients(
        tx,
        after,
        actorId,
        'STATUS',
        `status:${after.id}:${version}:${before.status}:${after.status}`,
        `${after.issueCode}: Trạng thái thay đổi từ ${statusNames[before.status]} sang ${statusNames[after.status]}.`,
      );
    }
  }

  async cancelIssueEmails(tx: Prisma.TransactionClient, issueId: string) {
    await tx.notificationEmailOutbox.updateMany({
      where: { notification: { issueId }, status: { in: ['PENDING', 'PROCESSING'] } },
      data: { status: 'CANCELED', leaseUntil: null, leaseToken: null },
    });
  }

  private async lock(tx: Prisma.TransactionClient, repoId: string) {
    await tx.$queryRaw`SELECT id FROM "Repository" WHERE id=${repoId} FOR UPDATE`;
  }

  private async notifyRecipients(
    tx: Prisma.TransactionClient,
    issue: Issue,
    actorId: string | null,
    type: NotificationType,
    key: string,
    message: string,
  ) {
    if (!issue.assigneeId && !unassignedDeadlineBroadcast(type, issue.assigneeId, key)) return;
    const members = await tx.repositoryMember.findMany({
      where: {
        repositoryId: issue.repoId,
        isActive: true,
        userId: { not: null },
        ...(issue.assigneeId ? { id: issue.assigneeId } : {}),
      },
    });
    for (const userId of new Set(
      members.flatMap((member) => (member.userId ? [member.userId] : [])),
    )) {
      await enqueueNotification(tx, {
        userId,
        actorId,
        repositoryId: issue.repoId,
        issueId: issue.id,
        type,
        eventKey: `${key}:${userId}`,
        title: `${issue.issueCode}: ${groupNames[type]} - ${issue.title}`,
        message,
      });
    }
  }

  async scheduleDeadlines(now = new Date()) {
    if (new Date(now.getTime() + 420 * 60000).getUTCHours() < 8) return;
    // Re-read under the same project lock used by issue/membership mutations.
    const candidates = await this.prisma.issue.findMany({
      where: {
        deletedAt: null,
        endDate: { not: null },
        status: { notIn: ['done', 'verified', 'closed', 'rejected', 'canceled'] },
      },
      select: { id: true, repoId: true },
    });
    for (const candidate of candidates) {
      await this.prisma.$transaction(async (tx) => {
        await this.lock(tx, candidate.repoId);
        const issue = await tx.issue.findUnique({ where: { id: candidate.id } });
        if (!issue || issue.deletedAt || !issue.endDate || deadlineTerminal(issue.status)) return;
        const stage = deadlineStage(issue.endDate, now);
        if (!stage) return;
        await this.notifyRecipients(
          tx,
          issue,
          null,
          'DEADLINE',
          `deadline:${issue.id}:${issue.endDate.toISOString().slice(0, 10)}:${stage}`,
          `${issue.issueCode}: ${stage === 'PREVIOUS_DAY' ? 'Đến hạn vào ngày mai' : stage === 'DUE' ? 'Đến hạn hôm nay' : 'Đã quá hạn'}.`,
        );
      });
    }
  }
}
