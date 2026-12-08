import type { Repository, RepositoryMember } from '../../generated/prisma/client.js';

import type { GithubRepo } from '../../github/types/github.types.js';

export interface RepoAccess {
  github: GithubRepo;
  connected: Repository;
  member: RepositoryMember;
}
