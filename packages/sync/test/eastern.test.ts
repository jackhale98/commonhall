import { describe, expect, it } from 'vitest';
import { easternInstant } from '../src/eastern.ts';
import { billEvents } from '../src/federal/events.ts';

describe('easternInstant', () => {
  it('uses the offset in force that day', () => {
    expect(easternInstant('2026-01-14', '17:30')).toBe('2026-01-14T22:30:00.000Z');
    expect(easternInstant('2026-07-14', '17:30:00')).toBe('2026-07-14T21:30:00.000Z');
  });
  it('is right on the days the clocks change', () => {
    expect(easternInstant('2026-03-08', '01:00')).toBe('2026-03-08T06:00:00.000Z');
    expect(easternInstant('2026-03-08', '10:00')).toBe('2026-03-08T14:00:00.000Z');
    expect(easternInstant('2026-11-01', '10:00')).toBe('2026-11-01T15:00:00.000Z');
  });
});

describe('billEvents', () => {
  it('dates a summer action by daylight time', () => {
    const [event] = billEvents({
      id: '119-hr-1',
      billType: 'hr',
      number: 1,
      title: 'A bill',
      isNew: false,
      newActions: [{ action_date: '2026-07-14', action_time: '23:30:00', text: 'Passed House.', chamber: 'House' }],
      newCosponsors: [],
      statusBefore: 'in_committee',
      statusAfter: 'passed_one',
    } as unknown as Parameters<typeof billEvents>[0]);
    expect(event!.occurred_at).toBe('2026-07-15T03:30:00.000Z');
  });
});
