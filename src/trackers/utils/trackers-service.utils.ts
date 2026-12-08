import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client.js';

export function conflict(error: unknown): never {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002')
    throw new ConflictException({
      code: 'RESOURCE_CONFLICT',
      message: 'Tên hoặc prefix Tracker đã được sử dụng trong repository',
    });
  throw error;
}

export async function allocateIssueCode(
  tx: Prisma.TransactionClient,
  repoId: string,
  trackerId?: string,
) {
  const tracker = trackerId
    ? await tx.tracker.findFirst({ where: { id: trackerId, repositoryId: repoId, isActive: true } })
    : await tx.tracker.findFirst({
        where: { repositoryId: repoId, isActive: true },
        orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      });
  if (!tracker)
    throw new BadRequestException({
      code: 'TRACKER_INACTIVE',
      message: 'Cần chọn Tracker hoạt động trong repository. Hãy nhờ Owner kích hoạt Tracker.',
    });
  const result = await tx.tracker.updateMany({
    where: { id: tracker.id, repositoryId: repoId, isActive: true },
    data: { nextSequence: { increment: 1 } },
  });
  if (result.count !== 1)
    throw new BadRequestException({
      code: 'TRACKER_INACTIVE',
      message: 'Tracker đã bị vô hiệu hóa',
    });
  const current = await tx.tracker.findUniqueOrThrow({ where: { id: tracker.id } });
  return {
    trackerId: current.id,
    issueCode: `${current.prefix}-${String(current.nextSequence - 1).padStart(3, '0')}`,
  };
}
