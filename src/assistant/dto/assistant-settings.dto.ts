import { IsBoolean } from 'class-validator';
export class AssistantSettingsDto {
  @IsBoolean() enabled!: boolean;
}
