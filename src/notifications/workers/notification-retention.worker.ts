import { BATCH_SIZE } from '../constants/notification-retention-worker.constants.js';
import { POLICY_BATCH_SIZE } from '../constants/notification-retention-worker.constants.js';
import { INTERVAL_MS } from '../constants/notification-retention-worker.constants.js';
import { TERMINAL_EMAIL_STATUSES } from '../constants/notification-retention-worker.constants.js';
import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import type { Env } from '../../config/types/env.types.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import {
  notificationEventHash,
  retentionCutoff,
  validRetentionDays,
} from '../utils/notification-retention.rules.js';

@Injectable()
export class NotificationRetentionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationRetentionWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private stopped = false;
  private cursor?: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit() {
    if (!this.config.get('NOTIFICATION_WORKER_ENABLED', { infer: true })) return;
    const tick = () => {
      if (this.stopped || this.running) return;
      this.running = this.sweep()
        .catch(() => this.logger.error('Không thể dọn thông báo hết thời gian lưu; sẽ thử lại.'))
        .finally(() => {
          this.running = undefined;
        });
    };
    this.timer = setInterval(tick, INTERVAL_MS);
    this.timer.unref();
    tick();
  }

  async onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  async sweep(now = new Date()) {
    const policies = await this.prisma.notificationPreference.findMany({
      where: { retentionDays: { not: null }, ...(this.cursor ? { id: { gt: this.cursor } } : {}) },
      select: { id: true, userId: true, repositoryId: true },
      orderBy: { id: 'asc' },
      take: POLICY_BATCH_SIZE,
    });
    for (const policy of policies) {
      if (this.stopped) return;
      // Each project is isolated: a transient failure must not starve later policies.
      try {
        await this.cleanup(policy.userId, policy.repositoryId, now);
      } catch {
        this.logger.error('Không thể dọn một nhóm thông báo; sẽ thử lại ở lượt tiếp theo.');
      }
      this.cursor = policy.id;
    }
    if (policies.length < POLICY_BATCH_SIZE) this.cursor = undefined;
  }

  async cleanup(userId: string, repositoryId: string, now: Date) {
    return this.prisma.$transaction(
      async (tx) => {
        // Same lock as enqueue, membership mutations, and preference PATCH.
        const projects = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Repository" WHERE id=${repositoryId} FOR UPDATE`;
        if (!projects.length) return 0;
        const policy = await tx.notificationPreference.findUnique({
          where: { userId_repositoryId: { userId, repositoryId } },
        });
        const days = policy?.retentionDays;
        if (!validRetentionDays(days) || days === null) return 0;
        const scope = { userId, repositoryId, createdAt: { lt: retentionCutoff(now, days) } };
        const candidates = await tx.notification.findMany({
          where: { ...scope, NOT: { emailOutbox: { is: { status: 'PROCESSING' } } } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: BATCH_SIZE,
          select: { id: true },
        });
        if (!candidates.length) return 0;
        const ids = candidates.map((row) => row.id);
        // Atomic PENDING -> CANCELED prevents a worker from claiming expired mail.
        // If a worker already claimed it, retain the notification until delivery settles.
        await tx.notificationEmailOutbox.updateMany({
          where: { notificationId: { in: ids }, status: 'PENDING' },
          data: { status: 'CANCELED', leaseToken: null, leaseUntil: null },
        });
        const deletable = {
          ...scope,
          id: { in: ids },
          OR: [
            { emailOutbox: { is: null } },
            { emailOutbox: { is: { status: { in: TERMINAL_EMAIL_STATUSES } } } },
          ],
        };
        const rows = await tx.notification.findMany({
          where: deletable,
          select: { id: true, eventKey: true },
        });
        if (!rows.length) return 0;
        const receipts = rows.flatMap((row) =>
          row.eventKey
            ? [
                {
                  eventHash: notificationEventHash(row.eventKey),
                  userId,
                  repositoryId,
                },
              ]
            : [],
        );
        if (receipts.length)
          await tx.notificationReceipt.createMany({ data: receipts, skipDuplicates: true });
        // Outbox cascades. Comment/Mention/Issue and channel preferences are untouched.
        const result = await tx.notification.deleteMany({
          where: { ...deletable, id: { in: rows.map((row) => row.id) } },
        });
        return result.count;
      },
      { timeout: 15000 },
    );
  }
}
