import { describe, expect, it, vi } from 'vitest';
import { shownCongress } from './congress';

describe('shownCongress', () => {
  it('keeps the previous Congress up until the new one has bills and votes to show', async () => {
    const january = new Date('2027-01-05T12:00:00Z');
    expect(await shownCongress(january, async () => false)).toEqual({ shown: 119, upcoming: 120 });
    expect(await shownCongress(january, async (table) => table === 'bills')).toEqual({ shown: 119, upcoming: 120 });
    expect(await shownCongress(january, async () => true)).toEqual({ shown: 120, upcoming: null });
  });

  it('asks nothing for the rest of the Congress', async () => {
    const loaded = vi.fn(async () => false);
    expect(await shownCongress(new Date('2026-12-22T00:00:00Z'), loaded)).toEqual({ shown: 119, upcoming: null });
    expect(await shownCongress(new Date('2027-03-01T00:00:00Z'), loaded)).toEqual({ shown: 120, upcoming: null });
    expect(loaded).not.toHaveBeenCalled();
  });
});
