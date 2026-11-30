import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { CollaborationAccess } from '../collaboration/collaboration-access.service.js';
import { NotificationPreferencesController } from './notification-preferences.controller.js';
import { NotificationsController } from './notifications.controller.js';
import { NotificationsService } from './notifications.service.js';
import { NotificationWorker } from './notification.worker.js';
import { NotificationRetentionWorker } from './notification-retention.worker.js';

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
