import { MAX_TEXT_LENGTH } from '../constants/embedding-service.constants.js';

import { EMBEDDING_DIMENSIONS } from '../constants/gemini-service.constants.js';

export function buildIssueText(title: string, body: string | null | undefined): string {
  return `${title}\n\n${body ?? ''}`.trim().slice(0, MAX_TEXT_LENGTH);
}

export function toVectorLiteral(values: number[]): string {
  if (
    values.length !== EMBEDDING_DIMENSIONS ||
    values.some((v) => !Number.isFinite(v)) ||
    !values.some((v) => v !== 0)
  )
    throw new Error('Vector embedding không hợp lệ');
  return `[${values.join(',')}]`;
}
