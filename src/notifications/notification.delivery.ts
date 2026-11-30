import type { Prisma } from '../generated/prisma/client.js';
import { channels, type NotificationType } from './notification.rules.js';
import { notificationEventHash } from './notification-retention.rules.js';

export interface NotificationEvent {
  userId: string;
  actorId?: string | null;
  repositoryId: string;
  issueId?: string;
  commentId?: string;
  type: NotificationType;
  eventKey: string;
  title: string;
  message: string;
}
/** Caller holds the project row lock. Channel record + outbox commit together. */
export async function enqueueNotification(tx: Prisma.TransactionClient, event: NotificationEvent) {
  if (event.userId === event.actorId) return;
  const member = await tx.repositoryMember.findFirst({
    where: { repositoryId: event.repositoryId, userId: event.userId, isActive: true },
  });
  if (!member) return;
  const receipt = await tx.notificationReceipt.findUnique({
    where: { eventHash: notificationEventHash(event.eventKey) },
    select: { eventHash: true },
  });
  if (receipt) return;
  const prefs = await tx.notificationPreference.findUnique({
    where: { userId_repositoryId: { userId: event.userId, repositoryId: event.repositoryId } },
  });
  const { inApp, email } = channels(event.type, prefs);
  const { actorId: _actorId, ...data } = event;
  const inserted = await tx.notification.createMany({
    data: { ...data, inApp },
    skipDuplicates: true,
  });
  if (!inserted.count || !email) return;
  const notification = await tx.notification.findUniqueOrThrow({
    where: { eventKey: event.eventKey },
  });
  await tx.notificationEmailOutbox.create({ data: { notificationId: notification.id } });
}
