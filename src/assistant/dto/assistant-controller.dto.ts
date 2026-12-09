import { IsIn, IsString, MaxLength, IsUUID, IsOptional, MinLength } from 'class-validator';

export class ChatDto {
  @IsString() @MinLength(1) @MaxLength(4000) message!: string;
  @IsIn(['vi', 'en']) language!: string;
  @IsOptional() @IsUUID() sessionId?: string;
  @IsOptional() @IsUUID() requestId?: string;
}
