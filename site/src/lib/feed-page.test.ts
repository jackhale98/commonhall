import { describe, expect, it } from 'vitest';
import { addPage, feedDate } from './feed-page';

const event = (id: number) => ({
  id,
  target_type: 'bill',
  target_id: '119-hr-1',
  kind: 'action',
  occurred_at: '2026-12-01T12:00:00+00:00',
  payload: {},
});
const vote = (member: string, voteId: string) => ({
  id: null,
  target_type: 'member',
  target_id: member,
  kind: 'vote',
  occurred_at: '2026-12-02T01:29:00+00:00',
  payload: { vote_id: voteId },
});

describe('addPage', () => {
  it('drops entries already shown, including roll calls, which have no id', () => {
    const shown = [event(3), vote('A000001', 'house-119-2-1')];
    const next = [vote('A000001', 'house-119-2-1'), vote('B000002', 'house-119-2-1'), event(3), event(2), event(2)];
    expect(addPage(shown, next)).toEqual([...shown, vote('B000002', 'house-119-2-1'), event(2)]);
  });
});

describe('feedDate', () => {
  it('keeps the meeting date of a council roll call', () => {
    const council = {
      ...vote('boston-1', ''),
      occurred_at: '2026-12-09T00:00:00+00:00',
      payload: { local_vote_id: 'x' },
    };
    expect(feedDate(council)).toBe('2026-12-09');
    expect(feedDate(event(1))).toBe('2026-12-01T12:00:00+00:00');
  });
});
