import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AccessService } from '../access/access.service.js';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateTeamDto, ReplaceTeamMembersDto, UpdateTeamDto } from './team.dto.js';

const includeMembers = {
  members: {
    where: { repositoryMember: { isActive: true } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.TeamInclude;

function conflict(error: unknown): never {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002')
    throw new ConflictException({
      code: 'RESOURCE_CONFLICT',
      message: 'Tên Team đã được sử dụng trong Project',
    });
  throw error;
}

@Injectable()
export class TeamsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
  ) {}

  async list(user: User, projectId: string) {
    await this.access.requireMember(user, projectId);
    return this.prisma.team.findMany({
      where: { repositoryId: projectId },
      include: includeMembers,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  async create(user: User, projectId: string, dto: CreateTeamDto) {
    try {
      return await this.access.ownerTransaction(user, projectId, (tx) =>
        tx.team.create({
          data: { repositoryId: projectId, name: dto.name, description: dto.description },
          include: includeMembers,
        }),
      );
    } catch (error) {
      return conflict(error);
    }
  }

  async update(user: User, projectId: string, teamId: string, dto: UpdateTeamDto) {
    try {
      return await this.access.ownerTransaction(user, projectId, async (tx) => {
        await this.find(tx, projectId, teamId);
        return tx.team.update({
          where: { id: teamId, repositoryId: projectId },
          data: { name: dto.name, description: dto.description },
          include: includeMembers,
        });
      });
    } catch (error) {
      return conflict(error);
    }
  }

  async remove(user: User, projectId: string, teamId: string) {
    await this.access.ownerTransaction(user, projectId, async (tx) => {
      await this.find(tx, projectId, teamId);
      await tx.issue.updateMany({
        where: { repoId: projectId, teamId },
        data: { teamId: null },
      });
      await tx.team.delete({ where: { id: teamId, repositoryId: projectId } });
    });
    return { id: teamId };
  }

  async replaceMembers(user: User, projectId: string, teamId: string, dto: ReplaceTeamMembersDto) {
    return this.access.ownerTransaction(user, projectId, async (tx) => {
      await this.find(tx, projectId, teamId);
      const ids = dto.memberIds;
      if (new Set(ids).size !== ids.length)
        throw new BadRequestException('Danh sách thành viên Team không được trùng lặp');
      const members = await tx.repositoryMember.findMany({
        where: { id: { in: ids }, repositoryId: projectId, isActive: true },
        select: { id: true },
      });
      if (members.length !== ids.length)
        throw new BadRequestException(
          'Thành viên Team phải là thành viên đang hoạt động trong Project',
        );

      // Validate the complete replacement before removing any existing membership.
      await tx.teamMember.deleteMany({
        where: { teamId, repositoryId: projectId, repositoryMemberId: { notIn: ids } },
      });
      if (ids.length)
        await tx.teamMember.createMany({
          data: ids.map((repositoryMemberId) => ({
            teamId,
            repositoryId: projectId,
            repositoryMemberId,
          })),
          skipDuplicates: true,
        });
      return tx.team.findFirstOrThrow({
        where: { id: teamId, repositoryId: projectId },
        include: includeMembers,
      });
    });
  }

  private async find(tx: Prisma.TransactionClient, projectId: string, teamId: string) {
    const team = await tx.team.findFirst({ where: { id: teamId, repositoryId: projectId } });
    if (!team) throw new NotFoundException('Không tìm thấy Team trong Project');
    return team;
  }
}
