import { Body, Controller, Delete, Get, Res, UseGuards } from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import type { Response } from 'express';

import { CurrentUser } from '../../common/decorators/current-user.decorator.js';

import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';

import { SESSION_COOKIE } from '../../common/constants/request.constants.js';

import type { User } from '../../generated/prisma/client.js';

import type { Env } from '../../config/types/env.types.js';

import { AccountDeletionService } from '../services/account-deletion.service.js';

import { DeleteAccountDto } from '../dto/account-deletion.dto.js';

@Controller('users/me')
@UseGuards(JwtAuthGuard)
export class AccountDeletionController {
  constructor(
    private readonly deletion: AccountDeletionService,
    private readonly config: ConfigService<Env, true>,
  ) {}
  @Get('deletion-plan') plan(@CurrentUser() user: User) {
    return this.deletion.plan(user);
  }
  @Delete() async remove(
    @CurrentUser() user: User,
    @Body() input: DeleteAccountDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.deletion.remove(user, input);
    const production = this.config.get('NODE_ENV', { infer: true }) === 'production';
    res.clearCookie(SESSION_COOKIE, {
      httpOnly: true,
      secure: production,
      sameSite: production ? 'none' : 'lax',
      path: '/',
    });
    return result;
  }
}
