import { createHash } from 'node:crypto';

export const RETENTION_DAYS = [7, 14, 30, 90] as const;
export function validRetentionDays(value: unknown): value is number | null {
  return value === null || RETENTION_DAYS.some((days) => value === days);
}
export function notificationEventHash(eventKey: string) {
  return createHash('sha256').update(eventKey).digest('hex');
}
export function retentionCutoff(now: Date, days: number) {
  return new Date(now.getTime() - days * 86400000);
}
