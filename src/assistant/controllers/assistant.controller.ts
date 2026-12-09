import { ChatDto } from '../dto/assistant-controller.dto.js';
import { DeleteHistoryDto, HistorySettingsDto } from '../dto/history-settings.dto.js';
import { AssistantSettingsDto } from '../dto/assistant-settings.dto.js';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Query,
  Get,
  Post,
  Patch,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import { CurrentUser } from '../../common/decorators/current-user.decorator.js';

import type { User } from '../../generated/prisma/client.js';

import { AssistantHistoryService } from '../services/assistant-history.service.js';

import { AssistantService } from '../services/assistant.service.js';

@Controller('projects/:projectId/assistant')
@UseGuards(JwtAuthGuard)
export class AssistantController {
  constructor(
    private readonly assistant: AssistantService,
    private readonly history: AssistantHistoryService,
  ) {}
  @Patch('settings') updateAssistant(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Body() body: AssistantSettingsDto,
  ) {
    return this.assistant.setEnabled(u, p, body.enabled);
  }
  @Post('actions/:actionId/cancel') cancelAction(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Param('actionId', ParseUUIDPipe) id: string,
  ) {
    return this.assistant.cancel(u, p, id);
  }
  @Post('requests/:requestId/cancel') cancelRequest(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Param('requestId', ParseUUIDPipe) r: string,
  ) {
    return this.history.discard(u, p, r, 'CANCELED');
  }
  @Get('requests/:requestId') recoverRequest(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Param('requestId', ParseUUIDPipe) r: string,
  ) {
    return this.assistant.recover(u, p, r);
  }
  @Get('history-settings') settings(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
  ) {
    return this.history.settings(u, p);
  }
  @Patch('history-settings') updateSettings(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Body() body: HistorySettingsDto,
  ) {
    return this.history.updateSettings(u, p, body.retentionDays);
  }
  @Delete('conversations') removeAll(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Body() body: DeleteHistoryDto,
  ) {
    return this.history.removeAll(u, p, body.confirmed);
  }
  @Get('conversations') list(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Query('before') before?: string,
  ) {
    return this.history.list(u, p, before);
  }
  @Get('conversations/:id') messages(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Param('id', ParseUUIDPipe) c: string,
    @Query('before') before?: string,
  ) {
    if (before && !/^\d{1,15}$/.test(before)) throw new BadRequestException('Invalid cursor');
    return this.history.messages(u, p, c, before ? Number(before) : undefined);
  }
  @Delete('conversations/:id') remove(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Param('id', ParseUUIDPipe) c: string,
  ) {
    return this.history.remove(u, p, c);
  }
  @Get('capabilities') capabilities(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
  ) {
    return this.assistant.capabilities(u, p);
  }
  @Post('chat') chat(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Body() b: ChatDto,
  ) {
    const requestId = b.requestId ?? randomUUID();
    return this.assistant.chat(u, p, b.message, b.language, b.sessionId, requestId);
  }
  @Post('actions/:actionId/confirm') confirm(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Param('actionId', ParseUUIDPipe) a: string,
  ) {
    return this.assistant.confirm(u, p, a);
  }
}
