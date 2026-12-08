import { IsBoolean, IsIn, IsOptional, ValidateIf } from 'class-validator';

import { RETENTION_DAYS } from '../constants/notification-retention-rules.constants.js';

export class NotificationPreferencesDto {
  @IsOptional() @IsBoolean() assignment?: boolean;
  @IsOptional() @IsBoolean() mention?: boolean;
  @IsOptional() @IsBoolean() status?: boolean;
  @IsOptional() @IsBoolean() deadline?: boolean;
  @IsOptional() @IsBoolean() emailAssignment?: boolean;
  @IsOptional() @IsBoolean() emailMention?: boolean;
  @IsOptional() @IsBoolean() emailStatus?: boolean;
  @IsOptional() @IsBoolean() emailDeadline?: boolean;
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn([null, ...RETENTION_DAYS])
  retentionDays?: number | null;
}
