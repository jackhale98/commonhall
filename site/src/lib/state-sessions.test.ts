import { describe, expect, it } from 'vitest';
import type { StateSession } from './state-people';
import { sessionChoices, sessionLabel } from './state-sessions';

const session = (identifier: string, name: string | null, start: string | null, end: string | null): StateSession => ({
  state: 'MA',
  identifier,
  name,
  classification: 'primary',
  start_date: start,
  end_date: end,
});
const MA = [
  session('195th', '195th General Court', '2027-01-06', '2028-12-31'),
  session('194th', '194th General Court', '2025-01-01', '2026-12-31'),
];

describe('sessionLabel', () => {
  it('adds the years unless the name has them', () => {
    expect(sessionLabel('194th', MA[1])).toBe('194th General Court (2025–2026)');
    expect(sessionLabel('2027', session('2027', '2027 Regular Session', '2027-01-04', '2027-04-30'))).toBe(
      '2027 Regular Session',
    );
    expect(sessionLabel('34', session('34', '34th Legislature', '2025-01-21', null))).toBe('34th Legislature (2025)');
    expect(sessionLabel('2025-2026', session('2025-2026', '2025 Regular Session', '2025-01-08', '2026-12-31'))).toBe(
      '2025 Regular Session (2025–2026)',
    );
    const short = '70th Legislative Assembly (2027-28)';
    expect(sessionLabel('70', session('70', short, '2027-01-07', '2028-05-02'))).toBe(short);
    expect(sessionLabel('194th', session('194th', '194th Legislature (2025-2026)', '2025-01-01', '2026-07-31'))).toBe(
      '194th Legislature (2025-2026)',
    );
    expect(sessionLabel('x1')).toBe('x1');
  });
});

describe('sessionChoices', () => {
  const sessions = new Map([['MA', MA]]);
  it('opens on the newest session with bills, and stays on the last until the new one has some', () => {
    const last = { state: 'MA', session: '194th', loaded: 19473 };
    expect(
      sessionChoices([last], sessions)
        .get('MA')!
        .map((s) => s.id),
    ).toEqual(['194th']);
    const both = sessionChoices([last, { state: 'MA', session: '195th', loaded: 3 }], sessions).get('MA')!;
    expect(both.map((s) => s.id)).toEqual(['195th', '194th']);
    expect(both[0]).toEqual({ id: '195th', label: '195th General Court (2027–2028)', loaded: 3 });
  });
  it('puts a session without dates after those with them', () => {
    const list = sessionChoices(
      [
        { state: 'MA', session: 'zz', loaded: 5 },
        { state: 'MA', session: '194th', loaded: 5 },
      ],
      sessions,
    );
    expect(list.get('MA')!.map((s) => s.id)).toEqual(['194th', 'zz']);
  });
});
