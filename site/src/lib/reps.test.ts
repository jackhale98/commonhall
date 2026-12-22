import { describe, expect, it } from 'vitest';
import { councilFilter } from './reps';

describe('councilFilter', () => {
  it('takes the district’s councilor and the at-large ones', () => {
    expect(councilFilter(7)).toBe('(district.eq.7,seat.eq.At-Large)');
  });
  it('takes everyone when the city is matched as a whole (Bristol)', () => {
    expect(councilFilter(0)).toBeUndefined();
  });
});
