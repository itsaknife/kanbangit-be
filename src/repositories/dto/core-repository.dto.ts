import { IsString, IsUUID, Matches, Length } from 'class-validator';

export class RenameProjectDto {
  @IsString() @Length(1, 100) @Matches(/\S/) name!: string;
}

export class DeleteProjectDto {
  @IsString() @Length(1, 200) confirmation!: string;
}

export class ImportRepositoryDto {
  @IsString() @Matches(/^[1-9]\d*$/) githubId!: string;
}

export class TransferOwnerDto {
  @IsUUID() memberId!: string;
  @IsString() @Length(1, 200) confirmation!: string;
}
