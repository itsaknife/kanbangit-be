import { TOOL_NAMES } from '../constants/assistant-service.constants.js';
import { assistantTools } from '../constants/assistant-service.constants.js';
import type { Session } from '../types/assistant-service.types.js';
import type { Action } from '../types/assistant-service.types.js';
import type { RecoveryReply, RecoveryRow } from '../types/assistant-recovery.types.js';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import type { Content } from '@google/genai';

import { plainToInstance } from 'class-transformer';

import { validate } from 'class-validator';

import { AccessService } from '../../access/services/access.service.js';

import { GeminiService } from '../../ai/services/gemini.service.js';

import { assistantActionContext } from '../../common/contexts/assistant-action-context.js';

import { DashboardService } from '../../dashboard/services/dashboard.service.js';

import type { User } from '../../generated/prisma/client.js';

import { CreateIssueDto } from '../../issues/dto/create-issue.dto.js';
import { normalizeCreateIssue } from '../../issues/utils/normalize-create-issue.js';

import { IssueListQuery } from '../../issues/dto/issue-list.dto.js';

import { UpdateIssueDto } from '../../issues/dto/update-issue.dto.js';

import { UpdateStatusDto } from '../../issues/dto/update-status.dto.js';

import { IssuesService } from '../../issues/services/issues.service.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { AssistantHistoryService } from './assistant-history.service.js';

import { collectReferences, presentAssistantText } from '../utils/assistant-presentation.js';
import {
  formatIssueSearchResults,
  formatProjectSummary,
  type AssistantIssueSearchResult,
  type AssistantProjectSummary,
} from '../utils/assistant-read-results.js';

import { classifyScope, replyInScope, scopeReply } from '../utils/assistant-scope.js';
import { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

@Injectable()
export class AssistantService {
  private sessions = new Map<string, Session>();
  private rates = new Map<string, number[]>();
  private activeRequests = 0;

  constructor(
    private access: AccessService,
    private gemini: GeminiService,
    private issues: IssuesService,
    private dashboard: DashboardService,
    private prisma: PrismaService,
    private history?: AssistantHistoryService,
    private realtime?: RealtimeGateway,
  ) {}

  async capabilities(user: User, projectId: string) {
    const { member, connected } = await this.access.requireMember(user, projectId);
    const enabled = connected.aiAssistantEnabled !== false;
    return { role: member.role, enabled, tools: enabled ? TOOL_NAMES : [] };
  }

  async setEnabled(user: User, projectId: string, enabled: boolean) {
    await this.access.ownerTransaction(user, projectId, async (tx) => {
      await tx.repository.update({
        where: { id: projectId },
        data: { aiAssistantEnabled: enabled },
      });
      if (!enabled)
        await tx.$executeRaw`UPDATE "AssistantAction" SET state='EXPIRED',payload='{}'::jsonb WHERE "projectId"=${projectId} AND state='PENDING'`;
    });
    this.realtime?.emitCollaborationChanged(projectId);
    return { aiAssistantEnabled: enabled };
  }

  private async assertEnabled(user: User, projectId: string) {
    const access = await this.access.requireMember(user, projectId);
    if (access.connected.aiAssistantEnabled === false)
      throw new ForbiddenException('Assistant disabled');
    return access;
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

    for (const [field, entry] of Object.entries(value)) {
      if (entry === undefined) Reflect.deleteProperty(value, field);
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
    await this.assertEnabled(user, projectId);
    if (requestId && this.history) {
      const replay = await this.history.replay(user, projectId, message, requestId, sessionId);
      if (replay) {
        const recovered = await this.recover(user, projectId, requestId);
        return (
          recovered.reply ?? {
            sessionId: replay.sessionId,
            text: '',
            action: undefined,
            recoveryState: recovered.state,
          }
        );
      }
    }
    const now = Date.now();
    const timestamps = (this.rates.get(user.id) ?? []).filter((t) => t > now - 60000);
    if (timestamps.length >= 6 || this.activeRequests >= 200)
      throw new HttpException('Assistant request limit', 429);
    this.rates.set(user.id, [...timestamps, now]);
    this.activeRequests++;
    try {
      if (!this.history) return await this.respond(user, projectId, message, language, sessionId);
      const req = requestId ?? randomUUID();
      const turn = await this.history.begin(user, projectId, message, req, sessionId);
      if (turn.replay) {
        const recovered = await this.recover(user, projectId, req);
        return (
          recovered.reply ?? {
            sessionId: turn.replay.sessionId,
            text: '',
            action: undefined,
            recoveryState: recovered.state,
          }
        );
      }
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
      let actionId: string | undefined;
      try {
        const reply = await this.respond(user, projectId, message, language, turn.id, req);
        actionId = reply.action?.id;
        if (reply.action)
          await this.prisma
            .$executeRaw`UPDATE "AssistantAction" SET "conversationId"=${turn.id},"chatRequestId"=${req} WHERE id=${reply.action.id} AND "userId"=${user.id} AND "projectId"=${projectId}`;
        await this.assertEnabled(user, projectId);
        await this.history.finish(user, projectId, turn.id, req, reply.text);
        return reply;
      } catch (error) {
        if (actionId)
          await this.prisma
            .$executeRaw`UPDATE "AssistantAction" SET state='EXPIRED',payload='{}'::jsonb WHERE id=${actionId} AND state='PENDING'`;
        await this.history.discard(user, projectId, req, 'FAILED', false).catch(() => undefined);
        throw error;
      } finally {
        this.sessions.delete(turn.id);
      }
    } finally {
      this.activeRequests--;
    }
  }

  private async respond(
    user: User,
    projectId: string,
    message: string,
    language: string,
    sessionId?: string,
    requestId?: string,
  ) {
    const { connected } = await this.assertEnabled(user, projectId);
    this.gemini.assertProjectAllowed(connected);

    await this.prisma.$executeRaw`
      UPDATE "AssistantAction"
      SET payload = '{}'::jsonb, result = NULL,
          "contentClearedAt" = COALESCE("contentClearedAt", NOW()),
          state = CASE WHEN state = 'PENDING' THEN 'EXPIRED' ELSE state END
      WHERE "expiresAt" < NOW() - interval '1 day' AND "contentClearedAt" IS NULL
        AND state <> 'RUNNING'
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
        await this.assertEnabled(user, projectId);
        if (requestId) await this.history?.assertRequest(user, projectId, requestId);
        const output = await this.gemini.assistant(contents, availableTools, language);
        if (requestId) await this.history?.assertRequest(user, projectId, requestId);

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

        await this.assertEnabled(user, projectId);

        // Nhóm tool chỉ đọc dữ liệu (Read-only)
        if (tool === 'search_issues' || tool === 'get_project_summary') {
          if (tool === 'search_issues') {
            const query = await this.validateDto(IssueListQuery, args);
            if (![query.search, query.issueCode, query.title].some((value) => value?.trim())) {
              const text =
                language === 'vi'
                  ? 'Bạn muốn tìm theo mã Issue hay một phần tiêu đề?'
                  : 'Would you like to search by an issue code or part of its title?';
              session.contents = [
                ...session.contents,
                { role: 'user', parts: [{ text: message }] },
                { role: 'model', parts: [{ text }] },
              ].slice(-8);
              session.expires = Date.now() + 1_800_000;
              return { sessionId: id, text };
            }

            const page = Math.min(query.page ?? 1, 100);
            const result = await this.issues.list(user, projectId, {
              ...query,
              sortBy: query.issueCode ? 'issueCode' : query.title ? 'title' : 'updatedAt',
              sortOrder: query.issueCode || query.title ? 'asc' : 'desc',
              limit: 20,
              page,
            });
            const trackers = await this.prisma.tracker.findMany({
              where: { repositoryId: projectId },
              select: { id: true, name: true },
            });
            const trackerNames = new Map(trackers.map(({ id, name }) => [id, name]));
            const rows = Array.isArray(result) ? result : result.data;
            const pagination = Array.isArray(result)
              ? { page, limit: 20, total: result.length, totalPages: 1 }
              : result.pagination;
            const compactResult: AssistantIssueSearchResult = {
              data: rows.map((issue) => ({
                id: issue.id,
                issueCode: issue.issueCode,
                title: issue.title,
                body: issue.body?.slice(0, 400) ?? null,
                status: issue.status,
                priority: issue.priority,
                progress: issue.progress,
                trackerId: issue.trackerId,
                trackerName: trackerNames.get(issue.trackerId) ?? null,
                assignees: issue.assignees.map(({ login }) => login),
                endDate: issue.endDate,
                estimateMinutes: issue.estimateMinutes,
              })),
              pagination,
            };
            collectReferences(compactResult, referenceNames);
            for (const row of compactResult.data) {
              if (row.trackerName) referenceNames.set(row.trackerId.toLowerCase(), row.trackerName);
            }

            if (scope.intent === 'SEARCH') {
              const text = formatIssueSearchResults(compactResult, language);
              session.contents = [
                ...session.contents,
                { role: 'user', parts: [{ text: message }] },
                { role: 'model', parts: [{ text }] },
              ].slice(-8);
              session.expires = Date.now() + 1_800_000;
              return { sessionId: id, text };
            }

            const serializedResult = JSON.stringify(compactResult);
            contents.push(
              output.content ?? { role: 'model', parts: [{ functionCall: call }] },
              {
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
              },
            );
            continue;
          }

          const result = await this.summary(user, projectId, args);

          collectReferences(result, referenceNames);
          if (scope.intent === 'SUMMARY') {
            const text = formatProjectSummary(result.facts, language);
            session.contents = [
              ...session.contents,
              { role: 'user', parts: [{ text: message }] },
              { role: 'model', parts: [{ text }] },
            ].slice(-8);
            session.expires = Date.now() + 1_800_000;
            return { sessionId: id, text };
          }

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
          const normalized = normalizeCreateIssue(await this.validateDto(CreateIssueDto, payload));
          Object.assign(
            payload,
            Object.fromEntries(
              Object.entries(normalized).filter(([, value]) => value !== undefined),
            ),
          );
        }

        const actionId = randomUUID();
        await this.prisma.$executeRaw`
          INSERT INTO "AssistantAction" (id, "userId", "projectId", tool, payload, state, "expiresAt", "chatRequestId", "conversationId")
          VALUES (${actionId}, ${user.id}, ${projectId}, ${tool}, ${JSON.stringify(payload)}::jsonb, 'PENDING', NOW() + interval '10 minutes', ${requestId ?? null}, ${requestId ? id : null})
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
    const owner = facts.role === 'OWNER';
    const trackers = await this.prisma.tracker.findMany({
      where: { repositoryId: projectId, isActive: true },
      select: { id: true, name: true },
    });
    const members = await this.prisma.repositoryMember.findMany({
      where: { repositoryId: projectId, isActive: true },
      select: { id: true, login: true },
    });

    const summaryFacts: AssistantProjectSummary = {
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
      statuses: owner ? facts.trackers.statuses : facts.statuses,
      deadlines: {
        scope: owner ? 'PROJECT' : 'PERSONAL',
        upcomingTotal: facts.deadlines.upcoming.length,
        upcoming: facts.deadlines.upcoming.slice(0, 5).map(({ issueCode, title, endDate }) => ({
          issueCode,
          title,
          endDate,
        })),
        overdueTotal: facts.deadlines.overdue.length,
        overdue: facts.deadlines.overdue.slice(0, 5).map(({ issueCode, title, endDate }) => ({
          issueCode,
          title,
          endDate,
        })),
      },
      ...(owner
        ? {
            ownerDetails: {
              counters: facts.trackers.counters,
              workload: facts.workload.map(({ name, total }) => ({ name, total })),
              unassignedTotal: facts.unassigned.total,
              trackers: facts.trackers.byTracker.map(({ name, count, percentage }) => ({
                name,
                count,
                percentage,
              })),
            },
          }
        : {}),
    };

    return {
      facts: summaryFacts,
      internalReferences: { trackers, members },
    };
  }

  async recover(user: User, projectId: string, requestId: string): Promise<RecoveryReply> {
    const { connected } = await this.access.requireMember(user, projectId);
    const rows = await this.prisma.$queryRaw<RecoveryRow[]>`
      SELECT r.state,r."expiresAt" AS "requestExpiresAt",c.id AS "conversationId",c."expiresAt" AS "conversationExpiresAt",
        m.text AS "userText",reply.text,a.id AS "actionId",a.state AS "actionState",a."expiresAt"::timestamptz AS "actionExpiresAt",a.payload,a.tool,a."contentClearedAt"
      FROM "AssistantChatRequest" r
      LEFT JOIN "AssistantConversation" c ON c.id=r."conversationId" AND c."userId"=r."userId" AND c."projectId"=r."projectId"
      LEFT JOIN "AssistantMessage" m ON m."conversationId"=c.id AND m."requestId"=r.id AND m.role='user' AND m.state='COMPLETE'
      LEFT JOIN "AssistantMessage" reply ON reply."conversationId"=c.id AND reply."requestId"=r.id AND reply.role='assistant' AND reply.state='COMPLETE'
      LEFT JOIN "AssistantAction" a ON a."chatRequestId"=r.id AND a."userId"=r."userId" AND a."projectId"=r."projectId" AND a."conversationId"=c.id
      WHERE r.id=${requestId} AND r."userId"=${user.id} AND r."projectId"=${projectId}
      ORDER BY a."createdAt" DESC LIMIT 1
    `;
    const row = rows[0];
    if (!row) return { state: 'NOT_FOUND' };
    if (row.state === 'CANCELED' || row.state === 'FAILED') return { state: row.state };
    if (row.requestExpiresAt.getTime() <= Date.now()) return { state: 'EXPIRED' };
    if (row.state === 'PENDING') return { state: 'PROCESSING' };
    if (
      !row.conversationId ||
      !row.conversationExpiresAt ||
      row.conversationExpiresAt.getTime() <= Date.now() ||
      row.text === null
    )
      return { state: 'UNAVAILABLE' };
    if (row.actionState === 'SUCCEEDED') return { state: 'SUCCEEDED' };
    if (row.actionState === 'RUNNING') return { state: 'PROCESSING' };
    if (
      row.actionId &&
      (row.actionState !== 'PENDING' ||
        row.contentClearedAt ||
        !row.actionExpiresAt ||
        row.actionExpiresAt.getTime() <= Date.now())
    )
      return { state: row.actionState === 'CANCELED' ? 'CANCELED' : 'EXPIRED' };
    const reply: NonNullable<RecoveryReply['reply']> = {
      sessionId: row.conversationId,
      text: row.text,
    };
    if (row.actionId && row.tool && row.payload) {
      if (connected.aiAssistantEnabled === false) return { state: 'DISABLED' };
      let before: unknown = null;
      if (row.tool !== 'create_issue') {
        try {
          before = await this.issues.get(user, projectId, String(row.payload.issueId ?? ''));
        } catch {
          return { state: 'STALE' };
        }
        if ((before as { updatedAt: string }).updatedAt !== row.payload._expectedUpdatedAt)
          return { state: 'STALE' };
      }
      reply.action = {
        id: row.actionId,
        tool: row.tool,
        payload: row.payload,
        before,
        preview: await this.preview(projectId, row.payload, before),
      };
    }
    return { state: 'COMPLETE', userText: row.userText ?? undefined, reply };
  }

  async cancel(user: User, projectId: string, id: string) {
    await this.access.requireMember(user, projectId);
    const changed = await this.prisma.$executeRaw`
      UPDATE "AssistantAction" SET state = 'CANCELED', payload = '{}'::jsonb
      WHERE id = ${id} AND "userId" = ${user.id} AND "projectId" = ${projectId}
        AND state = 'PENDING'
    `;
    if (changed) return { canceled: true };
    const rows = await this.prisma.$queryRaw<{ state: string }[]>`
      SELECT state FROM "AssistantAction"
      WHERE id = ${id} AND "userId" = ${user.id} AND "projectId" = ${projectId}
    `;
    if (!rows[0]) throw new NotFoundException();
    if (rows[0].state === 'CANCELED') return { canceled: true };
    throw new ConflictException('Action is no longer pending; it cannot be canceled');
  }

  async confirm(user: User, projectId: string, id: string) {
    await this.assertEnabled(user, projectId);

    const rows = await this.prisma.$queryRaw<Action[]>`
      SELECT * FROM "AssistantAction"
      WHERE id = ${id} AND "userId" = ${user.id} AND "projectId" = ${projectId}
    `;
    const action = rows[0];

    if (!action) {
      throw new NotFoundException();
    }

    if (action.state === 'SUCCEEDED') {
      if (action.contentClearedAt || !action.result) return { alreadyExecuted: true, result: null };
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
