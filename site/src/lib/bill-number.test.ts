import { describe, expect, it } from 'vitest';
import { billNumber } from './bill-number';

describe('billNumber', () => {
  it('writes a bill number the way Open States stores it', () => {
    for (const typed of ['H1234', 'h 1234', 'H.1234', 'h. 01234', 'H-1234']) expect(billNumber(typed)).toBe('H 1234');
    expect(billNumber('hb5283')).toBe('HB 5283');
    expect(billNumber('H.R. 12')).toBe('HR 12');
  });
  it('leaves words and bare numbers alone', () => {
    for (const typed of ['housing', '1234', 'an act of 2026 relative', 'transportation 5'])
      expect(billNumber(typed)).toBeNull();
  });
});
