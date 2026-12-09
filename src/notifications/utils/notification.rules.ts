import { keys } from '../constants/notification-rules.constants.js';
import type { NotificationType } from '../types/notification-rules.types.js';
import type { IssueStatus, NotificationPreference } from '../../generated/prisma/client.js';

export function channels(type: NotificationType, prefs: NotificationPreference | null) {
  const [inApp, email] = keys[type];
  return { inApp: prefs?.[inApp] ?? true, email: prefs?.[email] ?? false };
}

export function unassignedDeadlineBroadcast(
  type: string,
  assigneeId: string | null | undefined,
  eventKey: string | null | undefined,
) {
  return type === 'DEADLINE' && !assigneeId && /:(PREVIOUS_DAY|DUE)(?::|$)/.test(eventKey ?? '');
}

export function deadlineTerminal(status: IssueStatus) {
  return ['done', 'verified', 'closed', 'rejected', 'canceled'].includes(status);
}

/** Catch up after 08:00 on the current Vietnam day. UTC+7 has no DST. */
export function deadlineStage(endDate: Date, now: Date): 'PREVIOUS_DAY' | 'DUE' | 'OVERDUE' | null {
  const localNow = new Date(now.getTime() + 420 * 60000);
  if (localNow.getUTCHours() < 8) return null;
  const today = Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate());
  const end = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate());
  const difference = Math.round((end - today) / 86400000);
  return difference === 1
    ? 'PREVIOUS_DAY'
    : difference === 0
      ? 'DUE'
      : difference < 0
        ? 'OVERDUE'
        : null;
}
