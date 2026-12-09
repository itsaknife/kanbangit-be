import type { Message } from '../types/assistant-history-service.types.js';
import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import {
  ASSISTANT_RETENTION_DAYS,
  DEFAULT_ASSISTANT_RETENTION_DAYS,
} from '../constants/assistant-history.constants.js';
import type { OnModuleInit, OnModuleDestroy } from '@nestjs/common';

import { randomUUID } from 'node:crypto';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { AccessService } from '../../access/services/access.service.js';

import type { User } from '../../generated/prisma/client.js';

@Injectable()
export class AssistantHistoryService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private cleaning = false;
  private lastCleanup = 0;
  private readonly logger = new Logger(AssistantHistoryService.name);
  onModuleInit() {
    const clean = () => {
      void this.cleanup().catch(() => this.logger.warn('Assistant history cleanup failed'));
    };
    clean();
    this.timer = setInterval(clean, 300000);
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
  private async cleanup(force = true) {
    if (this.cleaning || (!force && Date.now() - this.lastCleanup < 60000)) return;
    this.cleaning = true;
    try {
      await this.db.$transaction(async (tx) => {
        await tx.$executeRaw`UPDATE "AssistantAction" SET payload='{}'::jsonb,result=NULL,"contentClearedAt"=NOW(),state=CASE WHEN state='PENDING' THEN 'EXPIRED' ELSE state END WHERE "contentClearedAt" IS NULL AND state<>'RUNNING' AND "expiresAt"<NOW()-interval '1 day'`;
        await tx.$executeRaw`UPDATE "AssistantChatRequest" SET state='FAILED' WHERE state='PENDING' AND "expiresAt"<=NOW()`;
        await tx.$executeRaw`UPDATE "AssistantAction" SET state='EXPIRED',payload='{}'::jsonb WHERE state='PENDING' AND "chatRequestId" IN (SELECT id FROM "AssistantChatRequest" WHERE state IN ('FAILED','CANCELED'))`;
        await tx.$executeRaw`DELETE FROM "AssistantMessage" m WHERE m.state<>'COMPLETE' AND NOT EXISTS(SELECT 1 FROM "AssistantChatRequest" r WHERE r.id=m."requestId" AND r.state='PENDING' AND r."expiresAt">NOW())`;
        await tx.$executeRaw`UPDATE "AssistantConversation" SET "busyUntil"=NULL,"activeRequestId"=NULL WHERE "busyUntil"<=NOW()`;
        await tx.$executeRaw`DELETE FROM "AssistantConversation" c WHERE (c."busyUntil" IS NULL OR c."busyUntil"<=NOW()) AND NOT EXISTS(SELECT 1 FROM "AssistantMessage" m WHERE m."conversationId"=c.id)`;
        await tx.$executeRaw`DELETE FROM "AssistantChatRequest" WHERE "expiresAt"<NOW()-interval '1 day' AND state<>'PENDING'`;
        const expired = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "AssistantConversation" WHERE "expiresAt"<NOW() ORDER BY "expiresAt" LIMIT 50 FOR UPDATE SKIP LOCKED`;
        if (expired.length) {
          const ids = JSON.stringify(expired.map((row) => row.id));
          await tx.$executeRaw`UPDATE "AssistantAction" SET state='EXPIRED',payload='{}'::jsonb WHERE "conversationId" IN (SELECT jsonb_array_elements_text(${ids}::jsonb)) AND state='PENDING'`;
          await tx.$executeRaw`DELETE FROM "AssistantConversation" WHERE id IN (SELECT jsonb_array_elements_text(${ids}::jsonb))`;
        }
      });
    } finally {
      this.cleaning = false;
      this.lastCleanup = Date.now();
    }
  }
  constructor(
    private db: PrismaService,
    private access: AccessService,
  ) {}
  async replay(u: User, p: string, message: string, r: string, c?: string) {
    const rows = await this.db.$queryRaw<{ conversationId: string; text: string; reply: string }[]>`
      SELECT c.id AS "conversationId",m.text,a.text AS reply FROM "AssistantMessage" m JOIN "AssistantConversation" c ON c.id=m."conversationId" JOIN "AssistantMessage" a ON a."conversationId"=c.id AND a."requestId"=m."requestId" AND a.role='assistant' WHERE m."requestId"=${r} AND m.role='user' AND m.state='COMPLETE' AND c."userId"=${u.id} AND c."projectId"=${p} AND c."expiresAt">NOW()
    `;
    if (!rows[0]) return undefined;
    if (rows[0].text !== message || (c && rows[0].conversationId !== c))
      throw new ConflictException('Request ID reused');
    return { sessionId: rows[0].conversationId, text: rows[0].reply, action: undefined };
  }
  async assertRequest(u: User, p: string, r: string) {
    const rows = await this.db.$queryRaw<
      { state: string }[]
    >`SELECT state FROM "AssistantChatRequest" WHERE id=${r} AND "userId"=${u.id} AND "projectId"=${p} AND "expiresAt">NOW()`;
    if (rows[0]?.state !== 'PENDING') throw new ConflictException('Request canceled or expired');
  }

  async discard(u: User, p: string, r: string, state: 'FAILED' | 'CANCELED', checkAccess = true) {
    if (checkAccess) await this.access.requireMember(u, p);
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([u.id, p])},1))::text`;
      const rows = await tx.$queryRaw<
        { userId: string; projectId: string; state: string; conversationId: string | null }[]
      >`SELECT "userId","projectId",state,"conversationId" FROM "AssistantChatRequest" WHERE id=${r} FOR UPDATE`;
      const previous = rows[0];
      if (previous && (previous.userId !== u.id || previous.projectId !== p))
        throw new NotFoundException();
      if (previous?.state === 'CANCELED' || (state === 'FAILED' && previous?.state === 'COMPLETE'))
        return;
      await tx.$executeRaw`INSERT INTO "AssistantChatRequest"(id,"userId","projectId",state,"expiresAt") VALUES(${r},${u.id},${p},${state},NOW()+interval '1 day') ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,"expiresAt"=EXCLUDED."expiresAt"`;
      await tx.$executeRaw`UPDATE "AssistantAction" SET state='EXPIRED',payload='{}'::jsonb WHERE "chatRequestId"=${r} AND "userId"=${u.id} AND "projectId"=${p} AND state='PENDING'`;
      if (previous?.conversationId) {
        const c = previous.conversationId;
        await tx.$executeRaw`DELETE FROM "AssistantMessage" WHERE "conversationId"=${c} AND "requestId"=${r}`;
        await tx.$executeRaw`UPDATE "AssistantConversation" SET "busyUntil"=NULL,"activeRequestId"=NULL WHERE id=${c} AND "activeRequestId"=${r}`;
        await tx.$executeRaw`DELETE FROM "AssistantConversation" c WHERE c.id=${c} AND NOT EXISTS(SELECT 1 FROM "AssistantMessage" m WHERE m."conversationId"=c.id)`;
      }
    });
    return { canceled: true };
  }
  async settings(u: User, p: string) {
    await this.access.requireMember(u, p);
    const rows = await this.db.$queryRaw<{ retentionDays: number }[]>`
      SELECT "retentionDays" FROM "AssistantHistoryPreference" WHERE "userId"=${u.id} AND "projectId"=${p}
    `;
    return { retentionDays: rows[0]?.retentionDays ?? DEFAULT_ASSISTANT_RETENTION_DAYS };
  }
  async updateSettings(u: User, p: string, days: number) {
    if (!ASSISTANT_RETENTION_DAYS.some((d) => d === days))
      throw new BadRequestException('Invalid retention');
    await this.access.requireMember(u, p);
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([u.id, p])},1))::text`;
      await tx.$executeRaw`INSERT INTO "AssistantHistoryPreference"("userId","projectId","retentionDays") VALUES(${u.id},${p},${days}) ON CONFLICT ("userId","projectId") DO UPDATE SET "retentionDays"=EXCLUDED."retentionDays"`;
      await tx.$executeRaw`UPDATE "AssistantConversation" SET "expiresAt"="updatedAt"+make_interval(days => ${days}::int) WHERE "userId"=${u.id} AND "projectId"=${p} AND "expiresAt">NOW()`;
      // Invalidate pending previews immediately; physical conversation cleanup remains batched.
      await tx.$executeRaw`UPDATE "AssistantAction" SET state='EXPIRED',payload='{}'::jsonb WHERE state='PENDING' AND "conversationId" IN (SELECT id FROM "AssistantConversation" WHERE "userId"=${u.id} AND "projectId"=${p} AND "expiresAt"<=NOW())`;
    });
    return { retentionDays: days };
  }
  async removeAll(u: User, p: string, confirmed: boolean) {
    if (confirmed !== true) throw new BadRequestException('Confirmation required');
    await this.access.requireMember(u, p);
    const deleted = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([u.id, p])},1))::text`;
      await tx.$queryRaw`SELECT id FROM "AssistantConversation" WHERE "userId"=${u.id} AND "projectId"=${p} ORDER BY id FOR UPDATE`;
      await tx.$executeRaw`UPDATE "AssistantChatRequest" SET state='CANCELED',"expiresAt"=NOW()+interval '1 day' WHERE "userId"=${u.id} AND "projectId"=${p} AND state='PENDING'`;
      await tx.$executeRaw`UPDATE "AssistantAction" SET state='EXPIRED',payload='{}'::jsonb WHERE state='PENDING' AND "conversationId" IN (SELECT id FROM "AssistantConversation" WHERE "userId"=${u.id} AND "projectId"=${p})`;
      return tx.$executeRaw`DELETE FROM "AssistantConversation" WHERE "userId"=${u.id} AND "projectId"=${p}`;
    });
    return { deleted };
  }
  async list(u: User, p: string, before?: string) {
    await this.access.requireMember(u, p);
    return this.db
      .$queryRaw`SELECT id,title,"createdAt","updatedAt" FROM "AssistantConversation" WHERE "userId"=${u.id} AND "projectId"=${p} AND "expiresAt">NOW() AND EXISTS(SELECT 1 FROM "AssistantMessage" m WHERE m."conversationId"="AssistantConversation".id AND m.state='COMPLETE') AND (${before ?? null}::text IS NULL OR ("updatedAt",id) < (SELECT "updatedAt",id FROM "AssistantConversation" WHERE id=${before ?? null} AND "userId"=${u.id} AND "projectId"=${p})) ORDER BY "updatedAt" DESC,id DESC LIMIT 21`;
  }
  async messages(u: User, p: string, c: string, before?: number) {
    await this.owned(u, p, c);
    return this.db.$queryRaw<
      Message[]
    >`SELECT id,role,text,"requestId",state,"createdAt",sequence::text AS sequence FROM "AssistantMessage" WHERE "conversationId"=${c} AND state='COMPLETE' AND (${before ?? null}::bigint IS NULL OR sequence < ${before ?? null}) ORDER BY "AssistantMessage".sequence DESC LIMIT 31`;
  }
  private async owned(u: User, p: string, c: string) {
    await this.access.requireMember(u, p);
    const rows = await this.db.$queryRaw<
      unknown[]
    >`SELECT id FROM "AssistantConversation" WHERE id=${c} AND "userId"=${u.id} AND "projectId"=${p} AND "expiresAt">NOW()`;
    if (!rows.length) throw new NotFoundException('Conversation not found');
  }
  async remove(u: User, p: string, c: string) {
    await this.owned(u, p, c);
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([u.id, p])},1))::text`;
      await tx.$queryRaw`SELECT id FROM "AssistantConversation" WHERE id=${c} FOR UPDATE`;
      await tx.$executeRaw`UPDATE "AssistantChatRequest" SET state='CANCELED',"expiresAt"=NOW()+interval '1 day' WHERE "conversationId"=${c} AND "userId"=${u.id} AND "projectId"=${p} AND state='PENDING'`;
      await tx.$executeRaw`UPDATE "AssistantAction" SET state='EXPIRED',payload='{}'::jsonb WHERE "conversationId"=${c} AND state='PENDING'`;
      await tx.$executeRaw`DELETE FROM "AssistantConversation" WHERE id=${c} AND "userId"=${u.id} AND "projectId"=${p}`;
    });
    return { deleted: true };
  }
  async begin(u: User, p: string, message: string, requestId: string, conversationId?: string) {
    await this.access.requireMember(u, p);
    await this.cleanup(false);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([u.id, p])},1))::text`;
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${u.id + requestId},0))::text`;
      const previous = await tx.$queryRaw<
        (Message & { conversationId: string; userId: string; projectId: string })[]
      >`SELECT m.*,c."userId",c."projectId" FROM "AssistantMessage" m JOIN "AssistantConversation" c ON c.id=m."conversationId" WHERE m."requestId"=${requestId} AND m.role='user' AND c."userId"=${u.id} AND c."expiresAt">NOW()`;
      if (previous[0]) {
        const old = previous[0];
        if (
          old.projectId !== p ||
          old.text !== message ||
          (conversationId && old.conversationId !== conversationId)
        )
          throw new ConflictException('Request ID reused');
        if (old.state !== 'COMPLETE')
          throw new ConflictException('Request already submitted; open history');
        const replies = await tx.$queryRaw<
          Message[]
        >`SELECT * FROM "AssistantMessage" WHERE "conversationId"=${old.conversationId} AND "requestId"=${requestId} AND role='assistant'`;
        return {
          id: old.conversationId,
          contents: [] as Message[],
          replay: {
            sessionId: old.conversationId,
            text: replies[0]?.text ?? '',
            action: undefined,
          },
        };
      }
      const id = conversationId ?? randomUUID();
      const requests = await tx.$queryRaw<
        { state: string; userId: string; projectId: string }[]
      >`SELECT state,"userId","projectId" FROM "AssistantChatRequest" WHERE id=${requestId} FOR UPDATE`;
      if (requests.length) throw new ConflictException('Request canceled or already submitted');
      await tx.$executeRaw`INSERT INTO "AssistantChatRequest"(id,"userId","projectId","conversationId",state,"expiresAt") VALUES(${requestId},${u.id},${p},${id},'PENDING',NOW()+interval '10 minutes')`;
      const preferences = await tx.$queryRaw<
        { retentionDays: number }[]
      >`SELECT "retentionDays" FROM "AssistantHistoryPreference" WHERE "userId"=${u.id} AND "projectId"=${p}`;
      const retentionDays = preferences[0]?.retentionDays ?? DEFAULT_ASSISTANT_RETENTION_DAYS;
      if (!conversationId)
        await tx.$executeRaw`INSERT INTO "AssistantConversation"(id,"userId","projectId",title,"expiresAt") VALUES(${id},${u.id},${p},${message.slice(0, 100)},NOW()+make_interval(days => ${retentionDays}::int))`;
      const owned = await tx.$queryRaw<
        { busyUntil: Date | null }[]
      >`SELECT "busyUntil" FROM "AssistantConversation" WHERE id=${id} AND "userId"=${u.id} AND "projectId"=${p} AND "expiresAt">NOW() FOR UPDATE`;
      if (!owned.length) throw new NotFoundException('Conversation not found');
      if (owned[0].busyUntil && owned[0].busyUntil.getTime() > Date.now())
        throw new ConflictException('Conversation is processing');
      await tx.$executeRaw`UPDATE "AssistantConversation" SET "busyUntil"=NOW()+interval '10 minutes',"activeRequestId"=${requestId} WHERE id=${id}`;
      const contents = await tx.$queryRaw<
        Message[]
      >`SELECT * FROM "AssistantMessage" WHERE "conversationId"=${id} AND state='COMPLETE' ORDER BY sequence DESC LIMIT 8`;
      await tx.$executeRaw`INSERT INTO "AssistantMessage"(id,"conversationId","requestId",role,text,state) VALUES(${randomUUID()},${id},${requestId},'user',${message},'PENDING')`;
      return { id, contents: contents.reverse(), replay: undefined };
    });
  }
  async finish(u: User, p: string, c: string, r: string, text?: string) {
    if (text === undefined) {
      await this.discard(u, p, r, 'FAILED', false);
      return;
    }
    await this.access.requireMember(u, p);
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([u.id, p])},1))::text`;
      const request = await tx.$queryRaw<
        { state: string }[]
      >`SELECT state FROM "AssistantChatRequest" WHERE id=${r} AND "userId"=${u.id} AND "projectId"=${p} AND "expiresAt">NOW() FOR UPDATE`;
      if (request[0]?.state !== 'PENDING')
        throw new ConflictException('Request canceled or expired');
      const owned = await tx.$queryRaw<
        unknown[]
      >`SELECT id FROM "AssistantConversation" WHERE id=${c} AND "userId"=${u.id} AND "projectId"=${p} AND "activeRequestId"=${r} AND "expiresAt">NOW() FOR UPDATE`;
      if (!owned.length) throw new ConflictException('Conversation changed');
      await tx.$executeRaw`UPDATE "AssistantMessage" SET state=${text === undefined ? 'FAILED' : 'COMPLETE'} WHERE "conversationId"=${c} AND "requestId"=${r} AND role='user'`;
      if (text !== undefined)
        await tx.$executeRaw`INSERT INTO "AssistantMessage"(id,"conversationId","requestId",role,text,state) VALUES(${randomUUID()},${c},${r},'assistant',${text.slice(0, 16000)},'COMPLETE') ON CONFLICT DO NOTHING`;
      const preferences = await tx.$queryRaw<
        { retentionDays: number }[]
      >`SELECT "retentionDays" FROM "AssistantHistoryPreference" WHERE "userId"=${u.id} AND "projectId"=${p}`;
      const retentionDays = preferences[0]?.retentionDays ?? DEFAULT_ASSISTANT_RETENTION_DAYS;
      await tx.$executeRaw`UPDATE "AssistantConversation" SET "busyUntil"=NULL,"activeRequestId"=NULL,"updatedAt"=NOW(),"expiresAt"=NOW()+make_interval(days => ${retentionDays}::int) WHERE id=${c} AND "expiresAt">NOW()`;
      await tx.$executeRaw`UPDATE "AssistantChatRequest" SET state='COMPLETE',"expiresAt"=NOW()+interval '1 day' WHERE id=${r}`;
    });
  }
}
