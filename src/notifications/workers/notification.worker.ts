import { MAX_ATTEMPTS } from '../constants/notification-worker.constants.js';
import { LEASE_MS } from '../constants/notification-worker.constants.js';
import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { randomUUID } from 'node:crypto';

import type { Env } from '../../config/types/env.types.js';

import { MailService } from '../../mail/services/mail.service.js';

import { PrismaService } from '../../prisma/services/prisma.service.js';

import { NotificationsService } from '../services/notifications.service.js';
import { notificationEmail } from '../utils/notification-email.js';

import {
  channels,
  deadlineTerminal,
  unassignedDeadlineBroadcast,
} from '../utils/notification.rules.js';
import { NOTIFICATION_TYPES } from '../constants/notification-rules.constants.js';
import type { NotificationType } from '../types/notification-rules.types.js';

@Injectable()
export class NotificationWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private stopped = false;
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit() {
    if (!this.config.get('NOTIFICATION_WORKER_ENABLED', { infer: true })) return;
    const tick = () => {
      if (this.stopped || this.running) return;
      this.running = this.tick()
        .catch(() => this.logger.error('Không thể xử lý hàng đợi thông báo; sẽ thử lại.'))
        .finally(() => {
          this.running = undefined;
        });
    };
    this.timer = setInterval(tick, 60000);
    this.timer.unref();
    tick();
  }
  async onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }
  async tick(now = new Date()) {
    await this.notifications.scheduleDeadlines(now);
    await this.drain(now);
  }
  async drain(now = new Date()) {
    // Disabled/unconfigured transport leaves the durable queue untouched.
    if (!this.mail.configured) return;
    const jobs = await this.prisma.notificationEmailOutbox.findMany({
      where: {
        OR: [
          { status: 'PENDING', nextAttemptAt: { lte: now } },
          { status: 'PROCESSING', leaseUntil: { lte: now } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    for (const job of jobs) {
      if (this.stopped) break;
      await this.deliver(job.id, now);
    }
  }
  async deliver(id: string, now = new Date()) {
    if (!this.mail.configured) return;
    const leaseToken = randomUUID();
    const claimed = await this.prisma.notificationEmailOutbox.updateMany({
      where: {
        id,
        OR: [
          { status: 'PENDING', nextAttemptAt: { lte: now } },
          { status: 'PROCESSING', leaseUntil: { lte: now } },
        ],
      },
      data: {
        status: 'PROCESSING',
        leaseToken,
        leaseUntil: new Date(now.getTime() + LEASE_MS),
        attempts: { increment: 1 },
      },
    });
    if (!claimed.count) return;
    const owned = { id, status: 'PROCESSING', leaseToken };
    try {
      const job = await this.prisma.notificationEmailOutbox.findFirst({
        where: owned,
        include: {
          notification: {
            include: {
              issue: {
                select: {
                  id: true,
                  issueCode: true,
                  title: true,
                  status: true,
                  priority: true,
                  endDate: true,
                  assigneeId: true,
                  deletedAt: true,
                },
              },
              repository: { select: { id: true, displayName: true, fullName: true } },
              user: {
                include: {
                  identities: {
                    where: { emailVerified: true, email: { not: null } },
                    orderBy: { createdAt: 'asc' },
                  },
                },
              },
            },
          },
        },
      });
      if (!job) return;
      const notification = job.notification;
      const member = await this.prisma.repositoryMember.findFirst({
        where: {
          repositoryId: notification.repositoryId,
          userId: notification.userId,
          isActive: true,
        },
      });
      const prefs = await this.prisma.notificationPreference.findUnique({
        where: {
          userId_repositoryId: {
            userId: notification.userId,
            repositoryId: notification.repositoryId,
          },
        },
      });
      const issue = notification.issue;
      const type = notification.type as NotificationType;
      const isGroup = NOTIFICATION_TYPES.includes(type);
      const recipientAllowed =
        !isGroup ||
        type === 'MENTION' ||
        unassignedDeadlineBroadcast(type, issue?.assigneeId, notification.eventKey) ||
        member?.id === issue?.assigneeId;
      const staleDeadline =
        type === 'DEADLINE' &&
        (!issue?.endDate ||
          deadlineTerminal(issue.status) ||
          !notification.eventKey?.startsWith(
            `deadline:${issue.id}:${issue.endDate.toISOString().slice(0, 10)}:`,
          ));
      const address = notification.user.identities.find((identity) =>
        identity.email?.trim(),
      )?.email;
      if (
        !member ||
        !recipientAllowed ||
        issue?.deletedAt ||
        staleDeadline ||
        (isGroup && !channels(type, prefs).email) ||
        !address
      ) {
        await this.prisma.notificationEmailOutbox.updateMany({
          where: owned,
          data: { status: 'CANCELED', leaseUntil: null, leaseToken: null },
        });
        return;
      }
      if (job.attempts > MAX_ATTEMPTS) {
        await this.prisma.notificationEmailOutbox.updateMany({
          where: owned,
          data: {
            status: 'FAILED',
            leaseUntil: null,
            leaseToken: null,
            lastError: 'Đã hết số lần thử gửi email.',
          },
        });
        return;
      }
      // Compare again immediately before transport, so a canceled/expired lease cannot send.
      const stillOwned = await this.prisma.notificationEmailOutbox.count({
        where: { ...owned, leaseUntil: { gt: new Date() } },
      });
      if (!stillOwned) return;
      const email = notificationEmail(
        notification,
        job.notification.repository,
        issue,
        this.config.get('FRONTEND_URL', { infer: true }),
      );
      await this.mail.send(address!, notification.title, email.text, notification.id, email.html);
      await this.prisma.notificationEmailOutbox.updateMany({
        where: owned,
        data: {
          status: 'SENT',
          sentAt: new Date(),
          leaseUntil: null,
          leaseToken: null,
          lastError: null,
        },
      });
    } catch {
      const job = await this.prisma.notificationEmailOutbox.findFirst({ where: owned });
      if (!job) return;
      const failed = job.attempts >= MAX_ATTEMPTS;
      await this.prisma.notificationEmailOutbox.updateMany({
        where: owned,
        data: {
          status: failed ? 'FAILED' : 'PENDING',
          leaseUntil: null,
          leaseToken: null,
          nextAttemptAt: new Date(Date.now() + Math.min(3600000, 60000 * 2 ** (job.attempts - 1))),
          lastError: 'Chưa thể gửi email. Hệ thống sẽ thử lại theo chính sách hàng đợi.',
        },
      });
    }
  }
}
