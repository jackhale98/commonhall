import { describe, expect, it } from 'vitest';
import { matchCount } from './bill-search';

describe('matchCount', () => {
  it('counts every match below the cap', () => {
    expect(matchCount(1)).toBe('1 bill matching');
    expect(matchCount(37)).toBe('37 bills matching');
  });
  it('says when only the best matches are shown', () => {
    expect(matchCount(200)).toMatch(/^The 200 best matches/);
  });
});
