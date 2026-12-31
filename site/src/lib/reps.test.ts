import { describe, expect, it } from 'vitest';
import { councilors } from './reps';

const all = [
  { district: 7, seat: 'District 7' },
  { district: 8, seat: 'District 8' },
  { district: null, seat: 'At-Large' },
];

describe('councilors', () => {
  it('takes the district’s councilor and the at-large ones', () => {
    expect(councilors(all, 7)).toEqual([all[0], all[2]]);
  });
  it('takes everyone when the city is matched as a whole (Bristol)', () => {
    expect(councilors(all, 0)).toEqual(all);
  });
});
