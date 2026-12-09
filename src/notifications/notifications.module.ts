import { Global, Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';

import { CollaborationAccess } from '../collaboration/services/collaboration-access.service.js';

import { NotificationPreferencesController } from './controllers/notification-preferences.controller.js';

import { NotificationsController } from './controllers/notifications.controller.js';

import { NotificationsService } from './services/notifications.service.js';

import { NotificationWorker } from './workers/notification.worker.js';

import { NotificationRetentionWorker } from './workers/notification-retention.worker.js';

@Global()
@Module({
  imports: [AuthModule],
  controllers: [NotificationsController, NotificationPreferencesController],
  providers: [
    CollaborationAccess,
    NotificationsService,
    NotificationWorker,
    NotificationRetentionWorker,
  ],
  exports: [NotificationsService],
})
export class NotificationsModule {}
