import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { CollaborationAccess } from '../../collaboration/services/collaboration-access.service.js';

import type { User } from '../../generated/prisma/client.js';

import { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

@Injectable()
export class IssueDeletionService {
  constructor(
    private readonly access: CollaborationAccess,
    private readonly realtime: RealtimeGateway,
  ) {}

  async remove(user: User, repoId: string, id: string): Promise<{ id: string }> {
    const changed = await this.access.transaction(user, repoId, async (tx, member) => {
      if (member.role !== 'OWNER' && !member.canDeleteIssues)
        throw new ForbiddenException('Owner chưa cấp quyền xóa Issue cho bạn trong Project này');
      // Recheck active membership under the same project lock as hierarchy edits and sync.
      const issue = await tx.issue.findFirst({ where: { id, repoId } });
      if (!issue) throw new NotFoundException('Không tìm thấy Issue trong Project');
      if (issue.deletedAt) return false;
      if (await tx.issue.findFirst({ where: { repoId, parentId: id, deletedAt: null } }))
        throw new ConflictException({
          code: 'ISSUE_HAS_ACTIVE_CHILDREN',
          message: 'Cần xóa hoặc gỡ các Sub-issue đang hoạt động trước khi xóa Issue cha',
        });
      const deletedAt = new Date();
      await tx.issue.update({ where: { id }, data: { deletedAt } });
      // Keep the outbox for audit, but never send this hidden issue to GitHub again.
      await tx.syncJob.updateMany({
        where: { issueId: id, status: { in: ['PENDING', 'PROCESSING', 'RETRY_WAIT'] } },
        data: {
          status: 'FAILED',
          processedAt: deletedAt,
          nextRetryAt: null,
          lastError: 'Issue đã bị xóa trong KanbanGit',
        },
      });
      await tx.notificationEmailOutbox.updateMany({
        where: {
          notification: { issueId: id, repositoryId: repoId },
          status: { in: ['PENDING', 'PROCESSING'] },
        },
        data: { status: 'CANCELED', leaseToken: null, leaseUntil: null },
      });
      return true;
    });
    if (changed) this.realtime.emitIssueDeleted(repoId, id);
    return { id };
  }
}
