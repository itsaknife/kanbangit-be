import { Transform } from 'class-transformer';

import { IsEmail, IsString, IsUUID, Length, Matches, MaxLength } from 'class-validator';

export class SearchProjectUsersDto {
  @IsUUID()
  projectId!: string;

  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(2, 100)
  q!: string;
}

export class AddProjectMemberDto {
  @IsUUID()
  userId!: string;
}

export class InviteProjectMemberDto {
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsEmail()
  @MaxLength(254)
  email!: string;
}

export class AcceptProjectInvitationDto {
  @IsString()
  @Matches(/^[0-9a-f]{64}$/)
  token!: string;
}
