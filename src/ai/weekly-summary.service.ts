import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessService } from '../access/access.service.js';
import type { Env } from '../config/env.js';
import { type Issue, type User, type WeeklySummary } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { GeminiService } from './gemini.service.js';
import { summaryFacts, summaryRange } from './summary.rules.js';
import { toLocalDateString } from '../common/utils/week.js';
import { SUMMARY_SYSTEM_PROMPT } from './summary.prompt.js';

const MAX_LISTED_ISSUES = 30;

export interface WeeklySummaryDto {
  id: string;
  from: string;
  to: string;
  weekStart: string;
  weekEnd: string;
  content: string;
  createdAt: string;
}

type SummaryIssue = Pick<Issue, 'issueCode' | 'title'> & {
  assignee: {
    login: string;
    user: { displayName: string | null; name: string | null } | null;
  } | null;
};

function assigneeNames(issue: SummaryIssue): string {
  return (
    issue.assignee?.user?.displayName ||
    issue.assignee?.user?.name ||
    issue.assignee?.login ||
    'chưa giao cho ai'
  );
}

function describe(issues: SummaryIssue[]) {
  return {
    omitted: Math.max(0, issues.length - MAX_LISTED_ISSUES),
    items: issues.slice(0, MAX_LISTED_ISSUES).map((issue) => ({
      code: issue.issueCode,
      title: issue.title.slice(0, 500),
      currentAssignee: assigneeNames(issue).slice(0, 200),
    })),
  };
}

function toDto(summary: WeeklySummary): WeeklySummaryDto {
  return {
    id: summary.id,
    from: summary.weekStart,
    to: summary.weekEnd,
    weekStart: summary.weekStart,
    weekEnd: summary.weekEnd,
    content: summary.content,
    createdAt: summary.createdAt.toISOString(),
  };
}

@Injectable()
export class WeeklySummaryService {
  private readonly generating = new Set<string>();
  constructor(
    private readonly access: AccessService,
    private readonly prisma: PrismaService,
    private readonly gemini: GeminiService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Project-wide report is visible only to the active Owner. */
  async getLatest(user: User, repoId: string): Promise<WeeklySummaryDto> {
    await this.access.requireConnectedOwner(user, repoId);
    const latest = await this.prisma.weeklySummary.findFirst({
      where: { repoId },
      orderBy: { createdAt: 'desc' },
    });
    if (!latest) throw new NotFoundException('Chưa có báo cáo nào');
    return toDto(latest);
  }

  /** Tạo báo cáo mới bằng LLM. Chỉ owner được bấm, để tiết kiệm lượt gọi của gói miễn phí. */
  async generate(
    user: User,
    repoId: string,
    weekStart?: string,
    weekEnd?: string,
    from?: string,
    to?: string,
  ): Promise<WeeklySummaryDto> {
    const { connected } = await this.access.requireConnectedOwner(user, repoId);
    this.gemini.assertProjectAllowed(connected);
    if (this.generating.has(repoId))
      throw new ConflictException('Project đang tạo báo cáo AI, hãy chờ hoàn tất');
    this.generating.add(repoId);
    try {
      return await this.generateReport(user, repoId, weekStart, weekEnd, from, to);
    } finally {
      this.generating.delete(repoId);
    }
  }

  private async generateReport(
    user: User,
    repoId: string,
    weekStart?: string,
    weekEnd?: string,
    from?: string,
    to?: string,
  ): Promise<WeeklySummaryDto> {
    const range = summaryRange(
      { from, to, weekStart, weekEnd },
      this.config.get('TZ_OFFSET_MINUTES', { infer: true }),
    );

    const issues = await this.prisma.issue.findMany({
      where: { repoId, deletedAt: null, createdAt: { lt: new Date(range.cutoff) } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        issueCode: true,
        title: true,
        status: true,
        createdAt: true,
        assignee: { select: { login: true, user: { select: { displayName: true, name: true } } } },
        statusHistory: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { fromStatus: true, toStatus: true, createdAt: true },
        },
      },
    });
    const facts = summaryFacts(issues, range);
    const offsetMinutes = this.config.get('TZ_OFFSET_MINUTES', { infer: true });
    const asOf = new Date(range.cutoff - 1);
    const asOfLocalDate = toLocalDateString(asOf, offsetMinutes);
    const prompt = JSON.stringify({
      period: {
        from: range.from,
        to: range.to,
        offsetMinutes,
        asOf: asOf.toISOString(),
        asOfLocalDate,
        isPartial: range.cutoff === range.now + 1,
      },
      scope:
        'Issue chưa xóa trong Project. Assignee và title là hiện tại, không phải lịch sử phân công.',
      counts: {
        totalAtCutoff: facts.total,
        createdInPeriod: facts.created.length,
        completedInPeriod: facts.completed.length,
        reopenedInPeriod: facts.reopened.length,
        completedAtCutoff: facts.completedAtCutoff,
        inProgressAtCutoff: facts.inProgress.length,
        todoAtCutoff: facts.todo,
        unknownStatusAtCutoff: facts.unknown,
      },
      examples: {
        completedInPeriod: describe(facts.completed),
        createdInPeriod: describe(facts.created),
        reopenedInPeriod: describe(facts.reopened),
        inProgressAtCutoff: describe(facts.inProgress),
      },
    });

    const content = await this.gemini.generateText(SUMMARY_SYSTEM_PROMPT, prompt);
    await this.access.requireConnectedOwner(user, repoId);
    const saved = await this.prisma.weeklySummary.create({
      data: {
        repoId,
        weekStart: range.from,
        weekEnd: range.to,
        content,
        createdById: user.id,
      },
    });
    return toDto(saved);
  }
}
