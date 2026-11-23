export interface GithubInvitation {
  id: number;
  login: string | null;
  avatarUrl: string | null;
  createdAt: string;
}

export interface GithubInviteResult {
  status: 'INVITED' | 'ALREADY_MEMBER';
  invitation: GithubInvitation | null;
}

export function invitationView(row: {
  id: number;
  invitee: { login: string; avatar_url: string } | null;
  created_at: string;
}): GithubInvitation {
  return {
    id: row.id,
    login: row.invitee?.login ?? null,
    avatarUrl: row.invitee?.avatar_url ?? null,
    createdAt: row.created_at,
  };
}
