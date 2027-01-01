/** Open States' API as the state sync asks it, with bills a test can add and change. */
import { OPENSTATES_API } from '../../packages/sync/src/state/sync-state.ts';
import { OpenStatesClient, RequestBudget, type FetchLike } from '@civic/congress-client';

interface FakeBill {
  id: string;
  session: string;
  identifier: string;
  title: string;
  updated_at: string;
  latest_action_date: string;
  latest_action_description: string;
  sponsor?: string;
  cosponsors?: string[];
  subjects?: string[];
  abstract?: string;
  votes?: unknown[];
}

export class FakeOpenStates {
  sessions: Record<string, string> = { tx: '89', ca: '20252026' };
  people: Record<string, { id: string; name: string; party: string; chamber: string; district: string }[]> = {
    tx: [
      { id: 'ocd-person/tx-1', name: 'Sarah Eckhardt', party: 'Democratic', chamber: 'upper', district: '14' },
      { id: 'ocd-person/tx-2', name: 'Gina Hinojosa', party: 'Democratic', chamber: 'lower', district: '49' },
      { id: 'ocd-person/tx-3', name: 'Someone Else', party: 'Republican', chamber: 'lower', district: '1' },
    ],
    ca: [],
  };
  bills: Record<string, FakeBill[]> = { tx: [], ca: [] };
  requests: URL[] = [];
  /** The session listed ahead for a state. */
  upcoming: Record<string, object> = {};
  endOld = '2027-12-31';
  statesPerPage = 52;

  addBills(
    state: string,
    n: number,
    start = 1,
    updated = (i: number) =>
      `2026-03-${String(1 + (i % 28)).padStart(2, '0')}T10:00:00.${String(i).padStart(6, '0')}+00:00`,
  ) {
    for (let i = start; i < start + n; i++) {
      this.bills[state]!.push({
        id: `ocd-bill/${state}-${i}`,
        session: this.sessions[state]!,
        identifier: `HB ${i}`,
        title: `Relating to test ${i}.`,
        updated_at: updated(i),
        latest_action_date: '2026-03-01',
        latest_action_description: 'Referred to committee',
        sponsor: 'ocd-person/tx-2',
      });
    }
  }

  json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  fetch: FetchLike = async (input) => {
    const url = new URL(input);
    this.requests.push(url);
    const jur = url.searchParams.get('jurisdiction') ?? '';
    const state = /state:([a-z]{2})/.exec(jur)?.[1] ?? '';
    if (url.pathname === '/jurisdictions') {
      const per = this.statesPerPage;
      const page = Number(url.searchParams.get('page') ?? 1);
      const all = Object.entries(this.sessions);
      return this.json({
        results: all.slice((page - 1) * per, page * per).map(([s, id]) => ({
          id: `ocd-jurisdiction/country:us/state:${s}/government`,
          name: s.toUpperCase(),
          classification: 'state',
          legislative_sessions: [
            { identifier: id, name: id, classification: 'primary', start_date: '2025-01-01', end_date: this.endOld },
            ...(this.upcoming[s] ? [this.upcoming[s]] : []),
          ],
        })),
        pagination: { per_page: per, page, max_page: Math.ceil(all.length / per), total_items: all.length },
      });
    }
    if (url.pathname === '/people') {
      const results = (this.people[state] ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        party: p.party,
        current_role: {
          title: p.chamber === 'upper' ? 'Senator' : 'Representative',
          org_classification: p.chamber,
          district: p.district,
        },
        jurisdiction: {
          id: `ocd-jurisdiction/country:us/state:${state}/government`,
          name: state,
          classification: 'state',
        },
        openstates_url: `https://openstates.org/person/${p.id}`,
      }));
      return this.json({ results, pagination: { per_page: 50, page: 1, max_page: 1, total_items: results.length } });
    }
    if (url.pathname === '/people.geo') {
      const results = this.people
        .tx!.filter((p) => ['14', '49'].includes(p.district))
        .map((p) => ({
          id: p.id,
          name: p.name,
          party: p.party,
          current_role: { title: 'x', org_classification: p.chamber, district: p.district },
          jurisdiction: {
            id: 'ocd-jurisdiction/country:us/state:tx/government',
            name: 'Texas',
            classification: 'state',
          },
        }));
      // people.geo also returns federal members; they must be ignored.
      results.push({
        id: 'ocd-person/federal',
        name: 'Federal Person',
        party: 'D',
        current_role: { title: 'Senator', org_classification: 'upper', district: 'TX' },
        jurisdiction: {
          id: 'ocd-jurisdiction/country:us/government',
          name: 'United States',
          classification: 'country',
        },
      });
      return this.json({ results, pagination: { per_page: 50, page: 1, max_page: 1, total_items: results.length } });
    }
    if (url.pathname === '/bills') {
      const since = url.searchParams.get('updated_since');
      const page = Number(url.searchParams.get('page') ?? 1);
      const perPage = Number(url.searchParams.get('per_page') ?? 20);
      const desc = url.searchParams.get('sort') === 'updated_desc';
      const includes = url.searchParams.getAll('include');
      const all = (this.bills[state] ?? [])
        .filter((b) => b.session === url.searchParams.get('session'))
        .filter((b) => !since || b.updated_at >= since)
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.id.localeCompare(b.id));
      if (desc) all.reverse();
      const slice = all.slice((page - 1) * perPage, page * perPage);
      return this.json({
        results: slice.map((b) => ({
          id: b.id,
          session: b.session,
          jurisdiction: {
            id: `ocd-jurisdiction/country:us/state:${state}/government`,
            name: state,
            classification: 'state',
          },
          from_organization: { classification: 'lower' },
          identifier: b.identifier,
          title: b.title,
          classification: ['bill'],
          openstates_url: `https://openstates.org/${state}/bills/${b.session}/${b.identifier.replace(' ', '')}/`,
          first_action_date: '2026-03-01',
          latest_action_date: b.latest_action_date,
          latest_action_description: b.latest_action_description,
          updated_at: b.updated_at,
          subject: b.subjects ?? [],
          ...(includes.includes('abstracts') ? { abstracts: b.abstract ? [{ abstract: b.abstract }] : [] } : {}),
          ...(includes.includes('actions')
            ? {
                actions: [
                  { description: 'Filed', date: '2026-03-01', order: 1, organization: { classification: 'lower' } },
                  {
                    description: b.latest_action_description,
                    date: b.latest_action_date,
                    order: 2,
                    organization: { classification: 'lower' },
                  },
                ],
              }
            : {}),
          ...(includes.includes('votes') ? { votes: b.votes ?? [] } : {}),
          sponsorships: [
            ...(b.cosponsors ?? []).map((name) => ({ name, primary: false, classification: 'cosponsor' })),
            ...(b.sponsor
              ? [{ name: 'Gina Hinojosa', primary: true, person: { id: b.sponsor, name: 'Gina Hinojosa' } }]
              : []),
          ],
        })),
        pagination: {
          per_page: perPage,
          page,
          max_page: Math.max(1, Math.ceil(all.length / perPage)),
          total_items: all.length,
        },
      });
    }
    return this.json({ detail: 'not found' }, 404);
  };

  client(limit = 1000) {
    return new OpenStatesClient({
      apiKey: 'k',
      fetch: this.fetch,
      budget: new RequestBudget(limit, OPENSTATES_API),
      minIntervalMs: 0,
    });
  }
}
