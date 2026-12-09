import type { NotificationType } from './notification-rules.types.js';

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
