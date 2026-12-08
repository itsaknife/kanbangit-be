import { Equals, IsIn } from 'class-validator';
import { ASSISTANT_RETENTION_DAYS } from '../constants/assistant-history.constants.js';

export class HistorySettingsDto {
  @IsIn(ASSISTANT_RETENTION_DAYS)
  retentionDays!: number;
}

export class DeleteHistoryDto {
  @Equals(true)
  confirmed!: boolean;
}
