import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Query,
  Get,
  Post,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { IsIn, IsString, MaxLength, IsUUID, IsOptional, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import type { User } from '../generated/prisma/client.js';
import { AssistantHistoryService } from './assistant-history.service.js';
import { AssistantService } from './assistant.service.js';
class ChatDto {
  @IsString() @MinLength(1) @MaxLength(4000) message!: string;
  @IsIn(['vi', 'en']) language!: string;
  @IsOptional() @IsUUID() sessionId?: string;
  @IsOptional() @IsUUID() requestId?: string;
}
@Controller('projects/:projectId/assistant')
@UseGuards(JwtAuthGuard)
export class AssistantController {
  constructor(
    private readonly assistant: AssistantService,
    private readonly history: AssistantHistoryService,
  ) {}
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
    return this.assistant.chat(u, p, b.message, b.language, b.sessionId, b.requestId);
  }
  @Post('actions/:actionId/confirm') confirm(
    @CurrentUser() u: User,
    @Param('projectId', ParseUUIDPipe) p: string,
    @Param('actionId', ParseUUIDPipe) a: string,
  ) {
    return this.assistant.confirm(u, p, a);
  }
}
