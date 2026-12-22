import { describe, expect, it } from 'vitest';
import { lisToBioguideMap, summarizeLegislator, type Legislator } from '../src/legislators.ts';
import { OpenStatesClient, currentSession, jurisdictionToState, stateJurisdiction } from '../src/openstates.ts';
import { fixtureJson, json, replayFetch } from './helpers.ts';

describe('congress-legislators', () => {
  const legislators = fixtureJson<Legislator[]>('legislators/legislators-current.json');

  it('maps LIS ids to Bioguide ids for senators only', () => {
    const map = lisToBioguideMap(legislators);
    expect(map.get('S275')).toBe('C000127');
    expect([...map.keys()].every((k) => /^S\d+$/.test(k))).toBe(true);
  });

  it('summarises the current term', () => {
    const cantwell = summarizeLegislator(legislators.find((l) => l.id.bioguide === 'C000127')!);
    expect(cantwell).toMatchObject({
      chamber: 'senate',
      state: 'WA',
      district: null,
      lisId: 'S275',
      // ['S8WA00194', 'H2WA01054']: the Senate id, not her old House one.
      fecCandidateId: 'S8WA00194',
      nextElection: 2030,
    });
    const rep = summarizeLegislator(legislators.find((l) => l.terms.at(-1)!.type === 'rep')!);
    expect(rep?.chamber).toBe('house');
    expect(typeof rep?.district).toBe('number');
  });
});

describe('Open States helpers', () => {
  it('converts jurisdictions', () => {
    expect(jurisdictionToState('ocd-jurisdiction/country:us/state:ca/government')).toBe('CA');
    expect(jurisdictionToState('ocd-jurisdiction/country:us/district:dc/government')).toBe('DC');
    expect(stateJurisdiction('TX')).toBe('ocd-jurisdiction/country:us/state:tx/government');
  });

  it('picks the active session', () => {
    const sessions = [
      { identifier: '2023', name: '2023', classification: 'primary', start_date: '2023-01-01', end_date: '2023-12-31' },
      {
        identifier: '2025',
        name: '2025-2026',
        classification: 'primary',
        start_date: '2025-01-01',
        end_date: '2026-12-31',
      },
      {
        identifier: '2025S1',
        name: 'Special',
        classification: 'special',
        start_date: '2025-06-01',
        end_date: '2025-06-30',
      },
    ];
    expect(currentSession(sessions, new Date('2026-10-08'))?.identifier).toBe('2025');
    expect(currentSession(sessions.slice(0, 1), new Date('2026-10-08'))?.identifier).toBe('2023');
  });

  // Session records as Open States lists them (read from state_sessions, December 2026).
  it('counts a session from its start date, and not the ones listed ahead', () => {
    const today = new Date('2026-12-17');
    const february = new Date('2027-02-01');
    const tx = [
      {
        identifier: '87',
        name: '87th Legislature (2021)',
        classification: 'primary',
        start_date: '2021-01-12',
        end_date: '2021-05-31',
      },
      {
        identifier: '89R',
        name: '89th Legislature (2025)',
        classification: 'regular',
        start_date: '2025-01-14',
        end_date: '2025-06-02',
      },
      {
        identifier: '891',
        name: '89th Legislature, 1st Called Session (2025)',
        classification: 'special',
        start_date: '2025-07-21',
        end_date: '2025-08-15',
      },
      {
        identifier: '90R',
        name: '90th Legislature (2027)',
        classification: 'regular',
        start_date: '2027-01-12',
        end_date: '2027-05-31',
      },
    ];
    // Not an earlier one, and not a special session that has ended.
    expect(currentSession(tx, today)?.identifier).toBe('89R');
    expect(currentSession(tx, new Date('2027-01-12'))?.identifier).toBe('90R');
    expect(currentSession(tx, new Date('2025-03-01'))?.identifier).toBe('89R');
    const mo = [
      {
        identifier: '2018',
        name: '2018 Regular Session',
        classification: 'primary',
        start_date: '2017-12-01',
        end_date: null,
      },
      {
        identifier: '2026',
        name: '2026 Regular Session',
        classification: 'primary',
        start_date: '2026-01-07',
        end_date: '2026-05-15',
      },
      {
        identifier: '2027',
        name: '2027 Regular Session',
        classification: 'primary',
        start_date: '2027-01-06',
        end_date: '2027-05-14',
      },
    ];
    expect(currentSession(mo, today)?.identifier).toBe('2026');
    expect(currentSession(mo, february)?.identifier).toBe('2027');
    const tn = [
      {
        identifier: '106',
        name: '106th General Assembly',
        classification: 'primary',
        start_date: null,
        end_date: null,
      },
      {
        identifier: '114',
        name: '114th General Assembly',
        classification: 'primary',
        start_date: '2025-01-14',
        end_date: '2026-04-24',
      },
      {
        identifier: '115',
        name: '115th General Assembly',
        classification: 'primary',
        start_date: '2027-01-12',
        end_date: '2027-04-25',
      },
    ];
    expect(currentSession(tn, today)?.identifier).toBe('114');
    expect(currentSession(tn, february)?.identifier).toBe('115');
    // A list with nothing but the next session has only that to offer.
    expect(currentSession(tn.slice(2), today)?.identifier).toBe('115');
    // An open-ended session that is the latest to start is still current.
    expect(
      currentSession(
        [{ identifier: '2027', name: '2027', classification: 'primary', start_date: '2027-01-06', end_date: null }],
        new Date('2027-02-01'),
      )?.identifier,
    ).toBe('2027');
  });

  it('sends the key as a header and spaces requests', async () => {
    const seenHeaders: string[] = [];
    const waits: number[] = [];
    const fetch = replayFetch([
      {
        match: () => true,
        respond: () => json({ results: [], pagination: { page: 1, max_page: 1, per_page: 20, total_items: 0 } }),
      },
    ]);
    const wrapped = async (input: string, init?: RequestInit) => {
      seenHeaders.push(new Headers(init?.headers).get('x-api-key') ?? '');
      return fetch(input, init);
    };
    const client = new OpenStatesClient({
      apiKey: 'os-key',
      fetch: wrapped,
      minIntervalMs: 500,
      sleep: async (ms) => void waits.push(ms),
    });
    await client.bills({ jurisdiction: 'ca', session: '20252026', updatedSince: '2026-10-01' });
    await client.bills({ jurisdiction: 'ca', session: '20252026', page: 2 });
    expect(seenHeaders).toEqual(['os-key', 'os-key']);
    expect(waits).toHaveLength(1);
    const url = fetch.calls[0]!;
    expect(url.pathname).toBe('/bills');
    expect(url.searchParams.get('include')).toBe('sponsorships');
    expect(url.searchParams.get('updated_since')).toBe('2026-10-01');
    expect(url.search).not.toContain('os-key');
  });
});
