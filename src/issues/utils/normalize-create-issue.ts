import { BadRequestException } from '@nestjs/common';
import { IssuePriority, IssueStatus } from '../../generated/prisma/client.js';
import type { CreateIssueDto } from '../dto/create-issue.dto.js';

/** Shared by action preparation and persistence so confirmation shows effective values. */
export function normalizeCreateIssue(
  dto: CreateIssueDto,
): CreateIssueDto & Required<Pick<CreateIssueDto, 'status' | 'priority'>> {
  const title = dto.title.trim();
  if (!title) throw new BadRequestException('Tiêu đề bắt buộc');
  return {
    ...dto,
    title,
    status: dto.status ?? IssueStatus.todo,
    priority: dto.priority ?? IssuePriority.normal,
  };
}
