import { describe, expect, it } from 'vitest';
import { committeeTrail, shortCommitteeName, type CommitteeRef } from './committees';

const known = new Map<string, CommitteeRef>([
  ['hsju00', { parent: null, chamber: 'house', name: 'House Committee on the Judiciary' }],
  ['hsju01', { parent: 'hsju00', chamber: 'house', name: 'Immigration Integrity' }],
  ['jhje00', { parent: null, chamber: 'joint', name: 'Joint Economic Committee' }],
]);

describe('committee names', () => {
  it('link a subcommittee and the committee it belongs to', () => {
    expect(committeeTrail('hsju01', known)).toEqual([
      { code: 'hsju00', label: 'House Judiciary' },
      { code: 'hsju01', label: 'Immigration Integrity' },
    ]);
    expect(committeeTrail('hsju00', known)).toEqual([{ code: 'hsju00', label: 'House Judiciary' }]);
    // A name that already says whose it is isn't given the chamber twice.
    expect(committeeTrail('jhje00', known)).toEqual([{ code: 'jhje00', label: 'Joint Economic Committee' }]);
    expect(committeeTrail('gone00', known)).toEqual([]);
  });

  it('drop the words every committee shares', () => {
    expect(shortCommitteeName('House Permanent Select Committee on Intelligence')).toBe('Intelligence');
    expect(shortCommitteeName('Joint Committee of Congress on the Library')).toBe('Library');
  });
});
