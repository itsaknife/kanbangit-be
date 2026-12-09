import { Module } from '@nestjs/common';

import { IssuesModule } from '../issues/issues.module.js';

import { WebhooksController } from './controllers/webhooks.controller.js';

import { WebhooksService } from './services/webhooks.service.js';

@Module({
  imports: [IssuesModule],
  controllers: [WebhooksController],
  providers: [WebhooksService],
})
export class WebhooksModule {}
