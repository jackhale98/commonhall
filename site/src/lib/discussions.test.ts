import { describe, expect, it } from 'vitest';
import { closesAt, easternDay, hasEnded, isAcceptingInput, meetsResidency, opensAt } from './discussions';
import { formatDate } from './format';

const boston = { jurisdiction: 'ma-boston', district: 7, residency_required: true };

describe('discussion rules', () => {
  it('counts a discussion as over once closed or past its last day', () => {
    const now = new Date('2026-12-31T12:00:00Z');
    expect(hasEnded({ status: 'open', closes_at: null }, now)).toBe(false);
    expect(hasEnded({ status: 'open', closes_at: '2027-01-01T04:59:59Z' }, now)).toBe(false);
    expect(hasEnded({ status: 'open', closes_at: '2026-12-30T04:59:59Z' }, now)).toBe(true);
    expect(hasEnded({ status: 'closed', closes_at: null }, now)).toBe(true);
  });
  it('requires a saved address in the jurisdiction and district when residency is required', () => {
    expect(meetsResidency(boston, null)).toBe(false);
    expect(meetsResidency(boston, { state: 'MA', city: null, council_district: null })).toBe(false);
    expect(meetsResidency(boston, { state: 'MA', city: 'ma-boston', council_district: 4 })).toBe(false);
    expect(meetsResidency(boston, { state: 'MA', city: 'ma-boston', council_district: 7 })).toBe(true);
    expect(meetsResidency({ ...boston, district: null }, { state: 'MA', city: 'ma-boston', council_district: 4 })).toBe(
      true,
    );
    expect(
      meetsResidency(
        { jurisdiction: 'ma', district: null, residency_required: true },
        { state: 'NY', city: null, council_district: null },
      ),
    ).toBe(false);
    expect(meetsResidency({ ...boston, residency_required: false }, null)).toBe(true);
  });

  it('accepts input only while open and inside its window', () => {
    const now = new Date('2026-10-08T12:00:00Z');
    expect(isAcceptingInput({ status: 'open', opens_at: null, closes_at: null }, now)).toBe(true);
    expect(isAcceptingInput({ status: 'closed', opens_at: null, closes_at: null }, now)).toBe(false);
    expect(isAcceptingInput({ status: 'open', opens_at: '2026-10-09T00:00:00Z', closes_at: null }, now)).toBe(false);
    expect(isAcceptingInput({ status: 'open', opens_at: null, closes_at: '2026-10-08T11:00:00Z' }, now)).toBe(false);
  });
});

describe('opening and closing days', () => {
  it('run from the start to the end of the day in Eastern time, in winter and summer', () => {
    expect(opensAt('2026-12-01')).toBe('2026-12-01T05:00:00.000Z');
    expect(closesAt('2026-12-31')).toBe('2027-01-01T04:59:59.000Z');
    expect(closesAt('2026-07-04')).toBe('2026-07-05T03:59:59.000Z');
  });
  it('hold on the days the clocks change', () => {
    expect(opensAt('2027-03-14')).toBe('2027-03-14T05:00:00.000Z');
    expect(closesAt('2027-03-14')).toBe('2027-03-15T03:59:59.000Z');
    expect(opensAt('2026-11-01')).toBe('2026-11-01T04:00:00.000Z');
    expect(closesAt('2026-11-01')).toBe('2026-11-02T04:59:59.000Z');
  });
  it('come back as the same day in the form and on the page', () => {
    for (const day of ['2026-12-31', '2026-07-04', '2027-03-14', '2026-11-01']) {
      expect(easternDay(closesAt(day))).toBe(day);
      expect(easternDay(opensAt(day))).toBe(day);
    }
    expect(formatDate(closesAt('2026-12-31'))).toBe('Dec 31, 2026');
    expect(easternDay(null)).toBe('');
  });
  it('take votes through the evening of the closing day', () => {
    const d = { status: 'open' as const, opens_at: null, closes_at: closesAt('2026-12-31') };
    expect(isAcceptingInput(d, new Date('2027-01-01T02:00:00Z'))).toBe(true);
    expect(isAcceptingInput(d, new Date('2027-01-01T05:00:00Z'))).toBe(false);
  });
});
