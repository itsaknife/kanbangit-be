import type { Prisma } from '../../generated/prisma/client.js';

export const includeMembers = {
  members: {
    where: { repositoryMember: { isActive: true } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.TeamInclude;
