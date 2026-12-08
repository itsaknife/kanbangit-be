import 'reflect-metadata';

import { describe, expect, it } from 'vitest';

import { validate } from 'class-validator';

import { GenerateSummaryDto } from '../dto/generate-summary.dto.js';

import { summaryFacts, summaryRange } from '../utils/summary.rules.js';
import type { SummaryPeriod } from '../types/summary-rules.types.js';

import type { StatusSnapshot } from '../../common/types/issue-status.types.js';

const now = Date.parse('2026-11-24T05:00:00Z');

const day = (value: string) => new Date(value);

function issue(patch: Partial<StatusSnapshot & { createdAt: Date }> = {}) {
  return {
    status: 'in_progress' as const,
    createdAt: day('2026-10-01T00:00:00Z'),
    statusHistory: [
      {
        fromStatus: null,
        toStatus: 'in_progress' as const,
        createdAt: day('2026-10-01T00:00:00Z'),
      },
    ],
    ...patch,
  };
}

describe('AI report date range and history', () => {
  it('includes the whole final Vietnam day and clips ongoing ranges at request time', () => {
    expect(summaryRange({ from: '2026-11-01', to: '2026-11-02' }, 420, now)).toMatchObject({
      startUtc: Date.parse('2026-10-31T17:00:00Z'),
      cutoff: Date.parse('2026-11-02T17:00:00Z'),
    });
    expect(summaryRange({ from: '2026-11-01', to: '2026-11-30' }, 420, now).cutoff).toBe(now + 1);
    expect(summaryRange({}, 420, now)).toMatchObject({ from: '2026-11-23', to: '2026-11-29' });
    expect(
      summaryRange({ weekStart: '2026-11-18', weekEnd: '2026-11-22' }, 420, now),
    ).toMatchObject({ from: '2026-11-16', to: '2026-11-22' });
  });
  it.each<SummaryPeriod>([
    { from: '2026-11-01' },
    { to: '2026-11-02' },
    { from: '2026-02-30', to: '2026-03-01' },
    { from: '2026-11-02', to: '2026-11-01' },
    { from: '2025-01-01', to: '2026-11-01' },
    { from: '2026-11-25', to: '2026-11-26' },
    { from: '2026-11-01', to: '2026-11-02', weekStart: '2026-11-01' },
    { weekStart: '2026-02-30' },
    { weekStart: '2026-11-23', weekEnd: '2026-11-30' },
  ])('rejects invalid/mixed range %j', (input) => {
    expect(() => summaryRange(input, 420, now)).toThrow();
  });
  it('validates format through the request DTO', async () => {
    expect(
      await validate(Object.assign(new GenerateSummaryDto(), { from: '23/11/26' })),
    ).not.toHaveLength(0);
    expect(
      await validate(
        Object.assign(new GenerateSummaryDto(), { from: '2026-11-01', to: '2026-11-20' }),
      ),
    ).toHaveLength(0);
  });
  it('accepts 366 calendar days and same-day periods, rejecting 367 days', () => {
    expect(() => summaryRange({ from: '2025-11-24', to: '2026-11-24' }, 420, now)).not.toThrow();
    expect(() => summaryRange({ from: '2025-11-23', to: '2026-11-24' }, 420, now)).toThrow();
    expect(() => summaryRange({ from: '2026-11-24', to: '2026-11-24' }, 420, now)).not.toThrow();
  });
  it('uses older issues in the cutoff snapshot and excludes issues created after it', () => {
    const range = summaryRange({ from: '2026-11-01', to: '2026-11-10' }, 420, now);
    const facts = summaryFacts(
      [
        issue({
          status: 'closed',
          statusHistory: [
            { fromStatus: null, toStatus: 'in_progress', createdAt: day('2026-10-01') },
            { fromStatus: 'in_progress', toStatus: 'closed', createdAt: day('2026-11-15') },
          ],
        }),
        issue({ createdAt: day('2026-11-11') }),
        issue({ statusHistory: [] }),
      ],
      range,
    );
    expect(facts.total).toBe(2);
    expect(facts.created).toHaveLength(0);
    expect(facts.inProgress).toHaveLength(1);
    expect(facts.completedAtCutoff).toBe(0);
    expect(facts.unknown).toBe(1);
  });
  it('counts unique completion/reopen activity even when the issue has been reopened afterwards', () => {
    const range = summaryRange({ from: '2026-11-01', to: '2026-11-10' }, 420, now);
    const facts = summaryFacts(
      [
        issue({
          status: 'reopen',
          statusHistory: [
            { fromStatus: 'in_progress', toStatus: 'done', createdAt: day('2026-11-01') },
            { fromStatus: 'done', toStatus: 'closed', createdAt: day('2026-11-02') },
            { fromStatus: 'closed', toStatus: 'reopen', createdAt: day('2026-11-03') },
            { fromStatus: 'reopen', toStatus: 'done', createdAt: day('2026-11-04') },
            { fromStatus: 'done', toStatus: 'reopen', createdAt: day('2026-11-05') },
          ],
        }),
      ],
      range,
    );
    expect(facts.completed).toHaveLength(1);
    expect(facts.reopened).toHaveLength(1);
    expect(facts.completedAtCutoff).toBe(0);
  });
  it('records closing during the period even when Done happened before the period', () => {
    const facts = summaryFacts(
      [
        issue({
          status: 'closed',
          statusHistory: [
            { fromStatus: 'in_progress', toStatus: 'done', createdAt: day('2026-10-30') },
            { fromStatus: 'done', toStatus: 'closed', createdAt: day('2026-11-02') },
          ],
        }),
      ],
      summaryRange({ from: '2026-11-01', to: '2026-11-10' }, 420, now),
    );
    expect(facts.completed).toHaveLength(1);
    expect(facts.completedAtCutoff).toBe(1);
  });
  it('treats local midnight as an exclusive upper bound and current status only as a current snapshot', () => {
    const data = [
      issue({
        status: 'todo',
        statusHistory: [
          { fromStatus: 'in_progress', toStatus: 'done', createdAt: day('2026-11-02T17:00:00Z') },
        ],
      }),
    ];
    const historical = summaryFacts(
      data,
      summaryRange({ from: '2026-11-02', to: '2026-11-02' }, 420, now),
    );
    expect(historical.completed).toHaveLength(0);
    expect(historical.inProgress).toHaveLength(1);
    expect(summaryFacts(data, summaryRange({}, 420, now)).todo).toBe(1);
  });
});
