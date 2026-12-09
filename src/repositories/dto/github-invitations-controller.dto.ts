import { Transform } from 'class-transformer';
import { IsString, Length, Matches } from 'class-validator';

export class InviteGithubMemberDto {
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 39)
  @Matches(/^[a-z\d](?:[a-z\d]|-(?=[a-z\d]))*$/i)
  username!: string;
}

export class GithubInvitationIdDto {
  @Matches(/^[1-9]\d{0,14}$/)
  invitationId!: string;
}
