import type { FunctionDeclaration } from '@google/genai';

export const TOOL_NAMES = [
  'search_issues',
  'get_project_summary',
  'create_issue',
  'update_issue',
  'change_issue_status',
];

export const ISSUE_FIELDS = {
  title: { type: 'string' },
  body: { type: 'string' },
  trackerId: { type: 'string' },
  assigneeId: { type: 'string', nullable: true },
  teamId: { type: 'string', nullable: true },
  parentId: { type: 'string', nullable: true },
  startDate: { type: 'string', nullable: true },
  endDate: { type: 'string', nullable: true },
  estimateMinutes: { type: 'integer', nullable: true },
  priority: {
    type: 'string',
    enum: ['low', 'normal', 'high', 'urgent', 'immediate'],
  },
  status: {
    type: 'string',
    enum: [
      'todo',
      'in_progress',
      'done',
      'verified',
      'closed',
      'reopen',
      'rejected',
      'paused',
      'canceled',
    ],
  },
};

export const assistantTools: FunctionDeclaration[] = [
  {
    name: 'search_issues',
    description:
      'Search issues in current project. Use results to resolve exact issue IDs; ask when ambiguous.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        search: { type: 'string' },
        status: ISSUE_FIELDS.status,
        priority: ISSUE_FIELDS.priority,
        page: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_project_summary',
    description:
      'Read authorized dashboard facts, active tracker IDs and member IDs for current project.',
    parametersJsonSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'create_issue',
    description:
      'Prepare new issue for confirmation; trackerId and title required. Never invent IDs.',
    parametersJsonSchema: {
      type: 'object',
      properties: ISSUE_FIELDS,
      required: ['title', 'trackerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_issue',
    description: 'Prepare issue field updates for confirmation. Use exact issueId from search.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        issueId: { type: 'string' },
        ...ISSUE_FIELDS,
      },
      required: ['issueId'],
      additionalProperties: false,
    },
  },
  {
    name: 'change_issue_status',
    description: 'Prepare status change for confirmation.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        issueId: { type: 'string' },
        status: ISSUE_FIELDS.status,
      },
      required: ['issueId', 'status'],
      additionalProperties: false,
    },
  },
];
