import {
  IsBoolean,
  IsString,
  IsOptional,
  Length,
  Matches,
  IsUUID,
  IsArray,
  ArrayNotEmpty,
  ArrayMaxSize,
  ArrayUnique,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CreateLocalProjectDto {
  @IsString() @Length(1, 100) @Matches(/\S/) name!: string;
  @IsOptional() @IsString() @Length(0, 350) description?: string;
}

export class GithubSyncSettingsDto {
  @IsBoolean() enabled!: boolean;
}

export class MemberIssuePermissionDto {
  @IsBoolean() canDeleteIssues!: boolean;
}

export class MemberIssuePermissionChangeDto extends MemberIssuePermissionDto {
  @IsUUID() memberId!: string;
}

export class BatchMemberIssuePermissionsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(500)
  @ArrayUnique((change: MemberIssuePermissionChangeDto) => change?.memberId)
  @ValidateNested({ each: true })
  @Type(() => MemberIssuePermissionChangeDto)
  changes!: MemberIssuePermissionChangeDto[];
}
