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
      'Search issues only in the current project. Use issueCode for an exact internal code, title for title text, or search for broader text across code/title/description. Results are paginated; use page to continue. Use results to resolve exact issue IDs and ask when ambiguous.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', maxLength: 200 },
        issueCode: { type: 'string', maxLength: 100 },
        title: { type: 'string', maxLength: 200 },
        status: ISSUE_FIELDS.status,
        priority: ISSUE_FIELDS.priority,
        page: { type: 'integer', minimum: 1, maximum: 100 },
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
      'Prepare a new issue for confirmation; trackerId and title are required. If the user selected a tracker by name, resolve its active ID through get_project_summary. Never invent IDs.',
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
