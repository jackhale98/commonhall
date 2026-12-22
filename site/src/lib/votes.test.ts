import { describe, expect, it } from 'vitest';
import { thresholdNote, voteAbout, voteRow } from './votes';

const vote = {
  id: 'house-119-2-300',
  chamber: 'house' as const,
  roll_number: 300,
  date: null,
  question: 'On Motion to Suspend the Rules and Pass',
  result: 'Failed',
  yea_total: 182,
  nay_total: 150,
};

describe('votes', () => {
  it('names a threshold above a majority', () => {
    expect(thresholdNote('2/3')).toBe('two-thirds needed');
    expect(thresholdNote('3/5')).toBe('three-fifths needed');
    expect(thresholdNote('1/2')).toBeNull();
    expect(thresholdNote(null)).toBeNull();
  });
  it('carries the threshold in a compact row only when it matters', () => {
    expect(voteRow({ ...vote, majority_requirement: '2/3' }).m).toBe('2/3');
    expect('m' in voteRow({ ...vote, majority_requirement: '1/2' })).toBe(false);
  });
  it('heads a vote on a bill with the bill’s title', () => {
    expect(voteAbout({ ...vote, bill_id: '119-hr-10' }, 'Clean Water Act')).toEqual({
      bill: 'H.R. 10',
      subject: 'Clean Water Act',
    });
  });
});
