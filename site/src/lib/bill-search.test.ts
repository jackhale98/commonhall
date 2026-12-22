import { describe, expect, it } from 'vitest';
import { matchCount } from './bill-search';

describe('matchCount', () => {
  it('counts every match below the cap', () => {
    expect(matchCount(1, false)).toBe('1 bill matching');
    expect(matchCount(37, false)).toBe('37 bills matching');
  });
  it('says when only the best matches are shown', () => {
    expect(matchCount(200, false)).toMatch(/^The 200 best matches/);
  });
  it('says a filter looked only at the best matches', () => {
    expect(matchCount(12, true)).toBe('12 bills among the 200 best matches for your words');
  });
});
