import { Controller, Delete, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';

import { CurrentUser } from '../../common/decorators/current-user.decorator.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import type { User } from '../../generated/prisma/client.js';

import { IssueDeletionService } from '../services/issue-deletion.service.js';

@Controller(['projects/:repoId/issues', 'repositories/:repoId/issues'])
@UseGuards(JwtAuthGuard)
export class IssueDeletionController {
  constructor(private readonly deletion: IssueDeletionService) {}

  @Delete(':issueId')
  remove(
    @CurrentUser() user: User,
    @Param('repoId', ParseUUIDPipe) repoId: string,
    @Param('issueId', ParseUUIDPipe) issueId: string,
  ) {
    return this.deletion.remove(user, repoId, issueId);
  }
}
