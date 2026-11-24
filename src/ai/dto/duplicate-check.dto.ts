import { IsNotEmpty, IsOptional, IsString, MaxLength, Matches } from 'class-validator';

export class DuplicateCheckDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  @Matches(/\S/)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  body?: string;

  @IsOptional() @IsString() @MaxLength(20000) description?: string;
}
