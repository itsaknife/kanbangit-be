import { conflict } from '../utils/trackers-service.utils.js';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';

import type { Prisma, User } from '../../generated/prisma/client.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { AccessService } from '../../access/services/access.service.js';

import type { CreateTrackerDto, UpdateTrackerDto } from '../dto/tracker.dto.js';

@Injectable()
export class TrackersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
  ) {}
  async list(user: User, repoId: string) {
    await this.access.requireMember(user, repoId);
    return this.prisma.tracker.findMany({
      where: { repositoryId: repoId },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
  }
  async create(user: User, repoId: string, dto: CreateTrackerDto) {
    try {
      return await this.access.ownerTransaction(user, repoId, async (tx) => {
        const tracker = await tx.tracker.create({ data: { repositoryId: repoId, ...dto } });
        await this.reserve(tx, repoId, tracker.id, tracker.prefix);
        return tracker;
      });
    } catch (error) {
      return conflict(error);
    }
  }
  async update(user: User, repoId: string, trackerId: string, dto: UpdateTrackerDto) {
    try {
      return await this.access.ownerTransaction(user, repoId, async (tx) => {
        const tracker = await tx.tracker.findFirst({
          where: { id: trackerId, repositoryId: repoId },
        });
        if (!tracker) throw new NotFoundException('Không tìm thấy Tracker trong repository');
        if (dto.prefix) await this.reserve(tx, repoId, trackerId, dto.prefix);
        return tx.tracker.update({ where: { id: trackerId }, data: dto });
      });
    } catch (error) {
      return conflict(error);
    }
  }
  async setActive(user: User, repoId: string, trackerId: string, isActive: boolean) {
    return this.access.ownerTransaction(user, repoId, async (tx) => {
      const tracker = await tx.tracker.findFirst({
        where: { id: trackerId, repositoryId: repoId },
      });
      if (!tracker) throw new NotFoundException('Không tìm thấy Tracker trong repository');
      return tx.tracker.update({ where: { id: trackerId }, data: { isActive } });
    });
  }
  async remove(user: User, repoId: string, trackerId: string) {
    const inUse = () =>
      new ConflictException({
        code: 'TRACKER_IN_USE',
        message:
          'Tracker đã được Issue sử dụng. Hãy vô hiệu hóa thay vì xóa để giữ mã Issue và lịch sử.',
      });
    try {
      return await this.access.ownerTransaction(user, repoId, async (tx) => {
        // Serialize deletion against Issue-code allocation on the same Tracker.
        await tx.$queryRaw`SELECT id FROM "Tracker" WHERE id=${trackerId} AND "projectId"=${repoId} FOR UPDATE`;
        const tracker = await tx.tracker.findFirst({
          where: { id: trackerId, repositoryId: repoId },
        });
        if (!tracker) throw new NotFoundException('Không tìm thấy Tracker trong Project');
        // Historical Issue codes survive reassignment and soft deletion.
        if (tracker.nextSequence > 1 || (await tx.issue.count({ where: { repoId, trackerId } })))
          throw inUse();
        await tx.tracker.delete({ where: { id: trackerId, repositoryId: repoId } });
        return { id: trackerId };
      });
    } catch (error) {
      // A concurrent reassignment may acquire a foreign-key reference after the check.
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2003')
        throw inUse();
      throw error;
    }
  }
  private async reserve(
    tx: Prisma.TransactionClient,
    repoId: string,
    trackerId: string,
    prefix: string,
  ) {
    const reserved = await tx.trackerPrefix.findUnique({
      where: { repositoryId_prefix: { repositoryId: repoId, prefix } },
    });
    if (reserved && reserved.trackerId !== trackerId)
      throw new ConflictException({
        code: 'RESOURCE_CONFLICT',
        message: 'Prefix đã thuộc về Tracker khác, kể cả prefix cũ',
      });
    if (!reserved)
      await tx.trackerPrefix.create({ data: { repositoryId: repoId, trackerId, prefix } });
  }
}
