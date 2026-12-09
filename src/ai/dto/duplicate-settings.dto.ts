import { IsBoolean } from 'class-validator';

export class DuplicateSettingsDto {
  @IsBoolean() enabled!: boolean;
}
