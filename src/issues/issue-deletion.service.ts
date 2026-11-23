import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { AccessService } from '../access/access.service.js';
import type { User } from '../generated/prisma/client.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';

@Injectable()
export class IssueDeletionService {
  constructor(
    private readonly access: AccessService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async remove(user: User, repoId: string, id: string): Promise<{ id: string }> {
    await this.access.requireConnectedOwner(user, repoId);
    const changed = await this.access.ownerTransaction(user, repoId, async (tx) => {
      // ownerTransaction takes the same repository lock as hierarchy edits and sync.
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
