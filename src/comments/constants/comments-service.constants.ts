export const authorSelect = {
  id: true,
  login: true,
  avatarUrl: true,
  user: { select: { displayName: true, name: true, customAvatarUrl: true } },
} as const;

export const attachmentSelect = {
  id: true,
  fileName: true,
  mimeType: true,
  fileSize: true,
  createdAt: true,
} as const;

export const include = {
  author: { select: authorSelect },
  attachments: { select: attachmentSelect, orderBy: { createdAt: 'asc' as const } },
};
