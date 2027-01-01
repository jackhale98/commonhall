import { describe, expect, it } from 'vitest';
import { newEntries, seenNow } from './feed';
import { addPage, feedDate } from './feed-page';

const entry = (key: string, occurred_at = '2026-12-01T12:00:00+00:00', payload: Record<string, unknown> = {}) => ({
  key,
  occurred_at,
  payload,
});

describe('addPage', () => {
  it('drops entries already shown', () => {
    const shown = [entry('3'), entry('A000001:house-119-2-1')];
    const next = [entry('A000001:house-119-2-1'), entry('B000002:house-119-2-1'), entry('3'), entry('2'), entry('2')];
    expect(addPage(shown, next).map((e) => e.key)).toEqual([
      '3',
      'A000001:house-119-2-1',
      'B000002:house-119-2-1',
      '2',
    ]);
  });
});

describe('feedDate', () => {
  it('keeps the meeting date of a council roll call', () => {
    expect(feedDate(entry('x', '2026-12-09T00:00:00+00:00', { local_vote_id: 'x' }))).toBe('2026-12-09');
    expect(feedDate(entry('1'))).toBe('2026-12-01T12:00:00+00:00');
  });
});

describe('what is new in the feed', () => {
  const last = seenNow([entry('b', '2026-12-10T00:00:00Z'), entry('a', '2026-12-05T00:00:00Z')]);
  it('is what was not there last time, even if it reached us late', () => {
    const now = [entry('c', '2026-12-11T00:00:00Z'), entry('b', '2026-12-10T00:00:00Z'), entry('late', '2026-12-08')];
    expect(newEntries(now, last).map((e) => e.key)).toEqual(['c', 'late']);
  });
  it('is not the history of something just followed, nor anything on a first visit', () => {
    expect(newEntries([entry('old', '2026-11-01T00:00:00Z')], last)).toEqual([]);
    expect(newEntries([entry('c')], null)).toEqual([]);
  });
  it('starts from now when the feed was empty', () => {
    const empty = seenNow([], new Date('2026-12-10T12:00:00Z'));
    expect(newEntries([entry('x', '2026-12-10T00:00:00Z'), entry('y', '2026-12-01T00:00:00Z')], empty)).toHaveLength(1);
  });
});
