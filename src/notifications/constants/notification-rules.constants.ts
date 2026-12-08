export const NOTIFICATION_TYPES = ['ASSIGNMENT', 'MENTION', 'STATUS', 'DEADLINE'] as const;

export const preferenceDefaults = {
  assignment: true,
  mention: true,
  status: true,
  deadline: true,
  emailAssignment: false,
  emailMention: false,
  emailStatus: false,
  emailDeadline: false,
};

export const keys = {
  ASSIGNMENT: ['assignment', 'emailAssignment'],
  MENTION: ['mention', 'emailMention'],
  STATUS: ['status', 'emailStatus'],
  DEADLINE: ['deadline', 'emailDeadline'],
} as const;
