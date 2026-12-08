import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Content, FunctionDeclaration } from '@google/genai';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { AccessService } from '../access/access.service.js';
import { GeminiService } from '../ai/gemini.service.js';
import { assistantActionContext } from '../common/assistant-action-context.js';
import { DashboardService } from '../dashboard/dashboard.service.js';
import type { User } from '../generated/prisma/client.js';
import { CreateIssueDto } from '../issues/dto/create-issue.dto.js';
import { IssueListQuery } from '../issues/dto/issue-list.dto.js';
import { UpdateIssueDto } from '../issues/dto/update-issue.dto.js';
import { UpdateStatusDto } from '../issues/dto/update-status.dto.js';
import { IssuesService } from '../issues/issues.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AssistantHistoryService } from './assistant-history.service.js';
import { collectReferences, presentAssistantText } from './assistant-presentation.js';
import { classifyScope, replyInScope, scopeReply } from './assistant-scope.js';

const TOOL_NAMES = [
  'search_issues',
  'get_project_summary',
  'create_issue',
  'update_issue',
  'change_issue_status',
];

const ISSUE_FIELDS = {
  title: { type: 'string' },
  body: { type: 'string' },
  trackerId: { type: 'string' },
  assigneeId: { type: 'string', nullable: true },
  teamId: { type: 'string', nullable: true },
  parentId: { type: 'string', nullable: true },
  startDate: { type: 'string', nullable: true },
  endDate: { type: 'string', nullable: true },
  estimateMinutes: { type: 'integer', nullable: true },
  priority: {
    type: 'string',
    enum: ['low', 'normal', 'high', 'urgent', 'immediate'],
  },
  status: {
    type: 'string',
    enum: [
      'todo',
      'in_progress',
      'done',
      'verified',
      'closed',
      'reopen',
      'rejected',
      'paused',
      'canceled',
    ],
  },
};

export const assistantTools: FunctionDeclaration[] = [
  {
    name: 'search_issues',
    description:
      'Search issues in current project. Use results to resolve exact issue IDs; ask when ambiguous.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        search: { type: 'string' },
        status: ISSUE_FIELDS.status,
        priority: ISSUE_FIELDS.priority,
        page: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_project_summary',
    description:
      'Read authorized dashboard facts, active tracker IDs and member IDs for current project.',
    parametersJsonSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'create_issue',
    description:
      'Prepare new issue for confirmation; trackerId and title required. Never invent IDs.',
    parametersJsonSchema: {
      type: 'object',
      properties: ISSUE_FIELDS,
      required: ['title', 'trackerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_issue',
    description: 'Prepare issue field updates for confirmation. Use exact issueId from search.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        issueId: { type: 'string' },
        ...ISSUE_FIELDS,
      },
      required: ['issueId'],
      additionalProperties: false,
    },
  },
  {
    name: 'change_issue_status',
    description: 'Prepare status change for confirmation.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        issueId: { type: 'string' },
        status: ISSUE_FIELDS.status,
      },
      required: ['issueId', 'status'],
      additionalProperties: false,
    },
  },
];

interface Session {
  userId: string;
  projectId: string;
  expires: number;
  busy: boolean;
  contents: Content[];
}

interface Action {
  id: string;
  tool: string;
  payload: Record<string, unknown>;
  state: string;
  result: unknown;
  expiresAt: Date;
}

@Injectable()
export class AssistantService {
  private sessions = new Map<string, Session>();
  private rates = new Map<string, number[]>();

  constructor(
    private access: AccessService,
    private gemini: GeminiService,
    private issues: IssuesService,
    private dashboard: DashboardService,
    private prisma: PrismaService,
    private history?: AssistantHistoryService,
  ) {}

  async capabilities(user: User, projectId: string) {
    const { member } = await this.access.requireMember(user, projectId);
    return { role: member.role, tools: TOOL_NAMES };
  }

  private async validateDto<T extends object>(
    cls: new () => T,
    args: Record<string, unknown>,
  ): Promise<T> {
    const value = plainToInstance(cls, args);
    const errors = await validate(value, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

    if (errors.length > 0) {
      throw new BadRequestException('Invalid tool arguments');
    }

    return value;
  }

  async chat(
    user: User,
    projectId: string,
    message: string,
    language: string,
    sessionId?: string,
    requestId?: string,
  ) {
    if (!this.history) return this.respond(user, projectId, message, language, sessionId);
    const req = requestId ?? randomUUID();
    const turn = await this.history.begin(user, projectId, message, req, sessionId);
    if (turn.replay) return turn.replay;
    this.sessions.set(turn.id, {
      userId: user.id,
      projectId,
      expires: Date.now() + 1800000,
      busy: false,
      contents: turn.contents.map((m) => ({
        role: m.role === 'user' ? 'user' : 'model',
        parts: [{ text: m.text }],
      })),
    });
    try {
      const reply = await this.respond(user, projectId, message, language, turn.id);
      if (reply.action)
        await this.prisma
          .$executeRaw`UPDATE "AssistantAction" SET "conversationId"=${turn.id} WHERE id=${reply.action.id} AND "userId"=${user.id} AND "projectId"=${projectId}`;
      await this.history.finish(user, projectId, turn.id, req, reply.text);
      return reply;
    } catch (error) {
      await this.history.finish(user, projectId, turn.id, req).catch(() => undefined);
      throw error;
    } finally {
      this.sessions.delete(turn.id);
    }
  }

  private async respond(
    user: User,
    projectId: string,
    message: string,
    language: string,
    sessionId?: string,
  ) {
    const { connected } = await this.access.requireMember(user, projectId);
    this.gemini.assertProjectAllowed(connected);

    await this.prisma.$executeRaw`
      UPDATE "AssistantAction"
      SET payload = '{}'::jsonb, result = NULL, state = 'EXPIRED'
      WHERE "expiresAt" < NOW() - interval '1 day' AND state <> 'EXPIRED'
    `;

    // Dọn dẹp session hết hạn và kiểm tra rate limit
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (session.expires < now && !session.busy) {
        this.sessions.delete(id);
      }
    }

    for (const [id, timestamps] of this.rates) {
      if (!timestamps.some((time) => time > now - 60_000)) {
        this.rates.delete(id);
      }
    }

    const userRates = (this.rates.get(user.id) ?? []).filter((time) => time > now - 60_000);
    if (userRates.length >= 6) {
      throw new HttpException('Too many assistant requests', 429);
    }

    userRates.push(now);
    this.rates.set(user.id, userRates);

    // Khởi tạo hoặc lấy session hiện tại
    const id = sessionId ?? randomUUID();
    let session = this.sessions.get(id);

    if (sessionId && (!session || session.userId !== user.id || session.projectId !== projectId)) {
      throw new NotFoundException('Chat session expired');
    }

    if (!session) {
      if (this.sessions.size >= 200) {
        throw new HttpException('Assistant busy', 429);
      }

      session = {
        userId: user.id,
        projectId,
        expires: now + 1_800_000,
        busy: false,
        contents: [],
      };
      this.sessions.set(id, session);
    }

    if (session.busy) {
      throw new ConflictException('Chat is processing');
    }

    session.busy = true;
    const contents: Content[] = [...session.contents, { role: 'user', parts: [{ text: message }] }];
    const referenceNames = new Map<string, string>();

    try {
      const scope = await classifyScope(this.gemini, message, session.contents.slice(-4));
      if (!scope.tools.length) return { sessionId: id, text: scopeReply(language, scope.intent) };
      const availableTools = assistantTools.filter((tool) => scope.tools.includes(tool.name ?? ''));
      for (let round = 0; round < 4; round++) {
        await this.access.requireMember(user, projectId);
        const output = await this.gemini.assistant(contents, availableTools, language);

        if (output.calls.length > 1) {
          throw new BadRequestException('Only one tool per step is supported');
        }

        // Trả về câu trả lời trực tiếp nếu model không gọi tool
        if (!output.calls.length) {
          if (!output.text.trim() || !(await replyInScope(this.gemini, message, output.text)))
            return { sessionId: id, text: scopeReply(language, 'DENY') };
          const text = presentAssistantText(output.text, language, referenceNames);
          session.contents = [
            ...session.contents,
            { role: 'user', parts: [{ text: message }] },
            { role: 'model', parts: [{ text }] },
          ].slice(-8);
          session.expires = Date.now() + 1_800_000;

          return { sessionId: id, text };
        }

        const call = output.calls[0];
        const tool = call.name ?? '';
        const args = call.args ?? {};

        if (!scope.tools.includes(tool)) {
          throw new BadRequestException('Tool is not allowed');
        }

        await this.access.requireMember(user, projectId);

        // Nhóm tool chỉ đọc dữ liệu (Read-only)
        if (tool === 'search_issues' || tool === 'get_project_summary') {
          const result =
            tool === 'search_issues'
              ? await this.issues.list(user, projectId, {
                  ...(await this.validateDto(IssueListQuery, args)),
                  limit: 10,
                  page: Number(args.page ?? 1),
                })
              : await this.summary(user, projectId, args);

          collectReferences(result, referenceNames);

          const serializedResult = JSON.stringify(result);
          contents.push(output.content ?? { role: 'model', parts: [{ functionCall: call }] }, {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: tool,
                  id: call.id,
                  response: {
                    result: serializedResult.slice(0, 16_000),
                    truncated: serializedResult.length > 16_000,
                  },
                },
              },
            ],
          });
          continue;
        }

        // Nhóm tool thay đổi dữ liệu (Mutation - cần user xác nhận)
        const payload = { ...args };
        let before: unknown = null;

        if (tool !== 'create_issue') {
          const issueId = payload.issueId;
          delete payload.issueId;

          if (typeof issueId !== 'string') {
            throw new BadRequestException('issueId required');
          }

          before = await this.issues.get(user, projectId, issueId);

          const validatedData =
            tool === 'change_issue_status'
              ? await this.validateDto(UpdateStatusDto, payload)
              : await this.validateDto(UpdateIssueDto, payload);

          if (!Object.keys(validatedData).length) {
            throw new BadRequestException('No changes');
          }

          Object.assign(payload, validatedData, { issueId });
          payload._expectedUpdatedAt = (before as { updatedAt: string }).updatedAt;
        } else {
          await this.validateDto(CreateIssueDto, payload);
        }

        const actionId = randomUUID();
        await this.prisma.$executeRaw`
          INSERT INTO "AssistantAction" (id, "userId", "projectId", tool, payload, state, "expiresAt")
          VALUES (${actionId}, ${user.id}, ${projectId}, ${tool}, ${JSON.stringify(payload)}::jsonb, 'PENDING', NOW() + interval '10 minutes')
        `;

        session.contents = [
          ...session.contents,
          { role: 'user', parts: [{ text: message }] },
          {
            role: 'model',
            parts: [{ text: 'Action prepared; awaiting separate confirmation.' }],
          },
        ].slice(-12);

        return {
          sessionId: id,
          text:
            language === 'vi'
              ? 'Kiểm tra thay đổi trước khi xác nhận.'
              : 'Review changes before confirming.',
          action: {
            id: actionId,
            tool,
            payload,
            before,
            preview: await this.preview(projectId, payload, before),
          },
        };
      }

      throw new BadRequestException('Tool limit reached. Please narrow your request.');
    } finally {
      session.busy = false;
    }
  }

  private async preview(projectId: string, payload: Record<string, unknown>, before: unknown) {
    const previous = (before ?? {}) as Record<string, unknown>;

    const references: Record<string, (id: string) => Promise<string | null>> = {
      trackerId: async (id) => {
        const tracker = await this.prisma.tracker.findFirst({
          where: { id, repositoryId: projectId },
          select: { name: true },
        });
        return tracker?.name ?? null;
      },
      assigneeId: async (id) => {
        const member = await this.prisma.repositoryMember.findFirst({
          where: { id, repositoryId: projectId },
          select: {
            login: true,
            user: { select: { displayName: true, name: true } },
          },
        });
        return member?.user?.displayName || member?.user?.name || member?.login || null;
      },
      teamId: async (id) => {
        const team = await this.prisma.team.findFirst({
          where: { id, repositoryId: projectId },
          select: { name: true },
        });
        return team?.name ?? null;
      },
      parentId: async (id) => {
        const issue = await this.prisma.issue.findFirst({
          where: { id, repoId: projectId, deletedAt: null },
          select: { title: true },
        });
        return issue?.title ?? null;
      },
    };

    const visibleFields = [
      'title',
      'body',
      'trackerId',
      'assigneeId',
      'teamId',
      'parentId',
      'status',
      'priority',
      'startDate',
      'endDate',
      'estimateMinutes',
    ];

    const rows: { field: string; value: unknown; before?: unknown }[] = [];

    if (!('title' in payload) && previous.title) {
      rows.push({ field: 'title', value: previous.title });
    }

    for (const field of visibleFields) {
      if (!(field in payload)) continue;

      const resolveValue = async (val: unknown) =>
        references[field] && typeof val === 'string' ? references[field](val) : (val ?? null);

      const hasChanged = field in previous && previous[field] !== payload[field];

      rows.push({
        field,
        value: await resolveValue(payload[field]),
        ...(hasChanged ? { before: await resolveValue(previous[field]) } : {}),
      });
    }

    return rows;
  }

  private async summary(user: User, projectId: string, args: Record<string, unknown>) {
    if (Object.keys(args).length > 0) {
      throw new BadRequestException('No arguments allowed');
    }

    const facts = await this.dashboard.getStats(user, projectId);
    const trackers = await this.prisma.tracker.findMany({
      where: { repositoryId: projectId, isActive: true },
      select: { id: true, name: true },
    });
    const members = await this.prisma.repositoryMember.findMany({
      where: { repositoryId: projectId, isActive: true },
      select: { id: true, login: true },
    });

    return {
      facts: {
        role: facts.role,
        progress: {
          total: facts.progress.total,
          completed: facts.progress.completed,
          percentage: facts.progress.percentage,
        },
        personalProgress: {
          total: facts.personalProgress.total,
          completed: facts.personalProgress.completed,
          percentage: facts.personalProgress.percentage,
        },
        time: { totalMinutes: facts.time.totalMinutes },
      },
      internalReferences: { trackers, members },
    };
  }

  async confirm(user: User, projectId: string, id: string) {
    await this.access.requireMember(user, projectId);

    const rows = await this.prisma.$queryRaw<Action[]>`
      SELECT * FROM "AssistantAction"
      WHERE id = ${id} AND "userId" = ${user.id} AND "projectId" = ${projectId}
    `;
    const action = rows[0];

    if (!action) {
      throw new NotFoundException();
    }

    if (action.state === 'SUCCEEDED') {
      const res = action.result as Record<string, unknown>;
      return {
        result: {
          id: res.id,
          title: res.title,
          issueCode: res.issueCode,
          syncStatus: res.syncStatus,
        },
      };
    }

    if (action.state !== 'PENDING' || action.expiresAt.getTime() < Date.now()) {
      throw new ConflictException(
        'Action expired or already submitted; inspect the issue before trying again',
      );
    }

    const claimed = await this.prisma.$executeRaw`
      UPDATE "AssistantAction"
      SET state = 'RUNNING'
      WHERE id = ${id} AND state = 'PENDING' AND "expiresAt" > NOW()
    `;

    if (!claimed) {
      throw new ConflictException('Action already submitted');
    }

    try {
      const payload = { ...action.payload };
      const issueId = String(payload.issueId ?? '');
      delete payload.issueId;

      const expectedUpdatedAt = String(payload._expectedUpdatedAt ?? '');
      delete payload._expectedUpdatedAt;

      const result = await assistantActionContext.run(
        {
          id,
          userId: user.id,
          projectId,
          issueId: issueId || undefined,
          expectedUpdatedAt,
        },
        async () => {
          switch (action.tool) {
            case 'create_issue':
              return this.issues.create(
                user,
                projectId,
                await this.validateDto(CreateIssueDto, payload),
              );

            case 'update_issue':
              return this.issues.update(
                user,
                projectId,
                issueId,
                await this.validateDto(UpdateIssueDto, payload),
              );

            case 'change_issue_status': {
              const statusDto = await this.validateDto(UpdateStatusDto, payload);
              return this.issues.updateStatus(user, projectId, issueId, statusDto.status);
            }

            default:
              return null;
          }
        },
      );

      if (!result) {
        throw new BadRequestException('Invalid action');
      }

      await this.prisma.$executeRaw`
        UPDATE "AssistantAction"
        SET state = 'SUCCEEDED', result = ${JSON.stringify(result)}::jsonb
        WHERE id = ${id}
      `;

      return { result };
    } catch (error) {
      await this.prisma.$executeRaw`
        UPDATE "AssistantAction"
        SET state = 'REVIEW_REQUIRED'
        WHERE id = ${id} AND state = 'RUNNING'
      `;
      throw error;
    }
  }
}
