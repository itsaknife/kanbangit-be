import { Type } from 'class-transformer';

import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class ProjectDeletionDecision {
  @IsUUID() projectId!: string;
  @IsIn(['TRANSFER', 'DELETE']) action!: 'TRANSFER' | 'DELETE';
  @IsOptional() @IsUUID() successorId?: string;
  @IsOptional() @IsString() @MaxLength(300) projectName?: string;
}

export class DeleteAccountDto {
  @IsString() @MaxLength(100) confirmation!: string;
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ProjectDeletionDecision)
  projects!: ProjectDeletionDecision[];
}
