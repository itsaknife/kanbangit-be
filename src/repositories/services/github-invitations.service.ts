import { BadRequestException, Injectable } from '@nestjs/common';

import { AccessService } from '../../access/services/access.service.js';

import { GithubService } from '../../github/services/github.service.js';

import type { User } from '../../generated/prisma/client.js';

@Injectable()
export class GithubInvitationsService {
  constructor(
    private readonly access: AccessService,
    private readonly github: GithubService,
  ) {}

  private async project(user: User, id: string) {
    const { connected } = await this.access.requireConnectedOwner(user, id);
    if (connected.providerType !== 'GITHUB')
      throw new BadRequestException('Lời mời GitHub chỉ áp dụng cho Project GitHub');
    return connected;
  }

  async list(user: User, id: string) {
    return this.github.listRepositoryInvitations(user, await this.project(user, id));
  }

  async invite(user: User, id: string, username: string) {
    return this.github.inviteRepositoryCollaborator(user, await this.project(user, id), username);
  }

  async cancel(user: User, id: string, invitationId: number) {
    return this.github.cancelRepositoryInvitation(user, await this.project(user, id), invitationId);
  }
}
