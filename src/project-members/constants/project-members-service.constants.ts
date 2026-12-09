import type { Prisma } from '../../generated/prisma/client.js';

export const invitationSelect = {
  id: true,
  projectId: true,
  email: true,
  status: true,
  invitedById: true,
  expiresAt: true,
  acceptedById: true,
  acceptedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ProjectInvitationSelect;
