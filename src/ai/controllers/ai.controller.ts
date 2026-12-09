import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';

import { DuplicateSettingsDto } from '../dto/duplicate-settings.dto.js';

import { CurrentUser } from '../../common/decorators/current-user.decorator.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User } from '../../generated/prisma/client.js';

import { DuplicateService } from '../services/duplicate.service.js';

import { DuplicateCheckDto } from '../dto/duplicate-check.dto.js';

import { GenerateSummaryDto } from '../dto/generate-summary.dto.js';

import { WeeklySummaryService } from '../services/weekly-summary.service.js';

@Controller(['projects/:repoId/ai', 'repositories/:repoId/ai'])
@UseGuards(JwtAuthGuard)
export class AiController {
  @Patch('duplicate-detection') setDuplicateDetection(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) repoId: string,
    @Body() dto: DuplicateSettingsDto,
  ) {
    return this.duplicates.setEnabled(user, repoId, dto.enabled);
  }
  constructor(
    private readonly weeklySummary: WeeklySummaryService,
    private readonly duplicates: DuplicateService,
  ) {}

  @Get('weekly-summary')
  getWeeklySummary(@CurrentUser() user: User, @Param('repoId', ParseUUIDPipe) repoId: string) {
    return this.weeklySummary.getLatest(user, repoId);
  }

  @Post('weekly-summary')
  generateWeeklySummary(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) repoId: string,
    @Body() dto: GenerateSummaryDto,
  ) {
    return this.weeklySummary.generate(user, repoId, dto.weekStart, dto.weekEnd, dto.from, dto.to);
  }

  @Post('duplicate-check')
  checkDuplicate(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) repoId: string,
    @Body() dto: DuplicateCheckDto,
  ) {
    return this.duplicates.check(user, repoId, { ...dto, body: dto.description ?? dto.body });
  }
}
