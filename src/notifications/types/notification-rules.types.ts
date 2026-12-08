import { NOTIFICATION_TYPES } from '../constants/notification-rules.constants.js';

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
