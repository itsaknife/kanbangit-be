import { describe, it, expect } from 'vitest';

import { collectReferences, presentAssistantText } from '../utils/assistant-presentation.js';

const id = 'd8a52927-6098-48dd-9173-6d3858a6cf65';

describe('Assistant user-facing responses', () => {
  it('replaces internal IDs with names from tool results', () => {
    const names = new Map<string, string>();
    collectReferences({ internalReferences: { trackers: [{ id, name: 'Task' }] } }, names);
    expect(presentAssistantText(`Tracker: ${id}`, 'en', names)).toBe('Tracker: Task');
  });
  it('removes unknown UUIDs in both languages', () => {
    expect(presentAssistantText(id, 'en', new Map())).toBe('internal reference');
    expect(presentAssistantText(id, 'vi', new Map())).toBe('tham chiếu nội bộ');
  });
  it('formats dates while retaining issue titles and numbers', () => {
    expect(presentAssistantText('**Task 7**: 2026-12-08, 20 issues, 10%', 'en', new Map())).toBe(
      '**Task 7**: 08/12/26, 20 issues, 10%',
    );
  });
});
