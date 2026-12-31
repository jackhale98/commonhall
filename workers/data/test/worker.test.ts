import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import worker, { cacheKey, type Env } from '../src/index.ts';
import { ingestBills, isNotable, type BillBatchItem, type StateBillIn } from '../src/ingest.ts';
import {
  billDetail,
  billsByIdentifier,
  billsByIds,
  coverage,
  legislator,
  listBills,
  notableBills,
  votePositions,
} from '../src/read.ts';
import { testDb } from './sqlite.ts';

/** Four bills as stored in Supabase on 2026-12-17, with their sponsors, history and roll calls. */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/ma-ct-bills.json', import.meta.url), 'utf8')) as {
  bills: (StateBillIn & { abstract: string | null })[];
  sponsors: {
    bill_id: string;
    seq: number;
    person_id: string | null;
    name: string;
    is_primary: boolean;
    classification: string | null;
  }[];
  actions: {
    bill_id: string;
    seq: number;
    action_date: string | null;
    description: string;
    chamber: string | null;
    classification: string[];
  }[];
  votes: {
    id: string;
    bill_id: string;
    state: string;
    vote_date: string | null;
    motion: string | null;
    result: string | null;
    chamber: string | null;
    yes: number;
    no: number;
    other: number;
  }[];
  positions: { vote_id: string; seq: number; person_id: string | null; name: string; option: string }[];
};

const byIdentifier = (identifier: string) => fixture.bills.find((b) => b.identifier === identifier)!;
const SIGNED = byIdentifier('S 3236');
const BUDGET = byIdentifier('H 5700');
const FILLER = byIdentifier('HD 170');
const CT = byIdentifier('HB 5283');
const MA_SESSION = SIGNED.session;

/** What the sync sends for a fixture bill: the detail only for first-class states, as it does. */
function items(bills = fixture.bills): BillBatchItem[] {
  return bills.map((bill) => {
    const row: StateBillIn = {
      id: bill.id,
      state: bill.state,
      session: bill.session,
      identifier: bill.identifier,
      title: bill.title,
      chamber: bill.chamber,
      classification: bill.classification,
      first_action_date: bill.first_action_date,
      latest_action_date: bill.latest_action_date,
      latest_action_text: bill.latest_action_text,
      latest_passage_date: bill.latest_passage_date,
      primary_sponsor_id: bill.primary_sponsor_id,
      primary_sponsor_name: bill.primary_sponsor_name,
      openstates_url: bill.openstates_url,
      updated_at: bill.updated_at,
      subjects: bill.subjects,
      abstract: bill.abstract,
    };
    return {
      bill: row,
      sponsors: fixture.sponsors.filter((s) => s.bill_id === bill.id),
      actions: fixture.actions.filter((a) => a.bill_id === bill.id),
      votes: fixture.votes
        .filter((v) => v.bill_id === bill.id)
        .map(({ bill_id: _id, ...vote }) => ({
          vote,
          positions: fixture.positions.filter((p) => p.vote_id === vote.id).map((p) => ({ ...p, party: null })),
        })),
    };
  });
}

describe('ingest', () => {
  it('stores a page of bills with their detail, then writes nothing for the same page', async () => {
    const db = testDb();
    const first = await ingestBills(db, items());
    const children = fixture.sponsors.length + fixture.actions.length + fixture.votes.length + fixture.positions.length;
    expect(first.written).toBe(fixture.bills.length + children);
    expect(first.previous).toEqual({});

    const again = await ingestBills(db, items());
    expect(again.written).toBe(0);
    expect(again.previous[SIGNED.id]).toEqual({
      latest_action_date: SIGNED.latest_action_date,
      latest_action_text: SIGNED.latest_action_text,
    });
  });

  it('writes a changed bill and returns its earlier latest action', async () => {
    const db = testDb();
    await ingestBills(db, items());
    const [item] = items([CT]);
    item!.bill.latest_action_text = 'Passed the House';
    item!.bill.latest_action_date = '2026-12-16';
    const result = await ingestBills(db, [item!]);
    expect(result.written).toBe(1);
    expect(result.previous[CT.id]?.latest_action_text).toBe(CT.latest_action_text);
  });

  it('ignores a bill older than the one stored, with its detail', async () => {
    const db = testDb();
    await ingestBills(db, items([BUDGET]));
    const [stale] = items([BUDGET]);
    stale!.bill.updated_at = '2020-01-01T00:00:00+00:00';
    stale!.bill.latest_action_text = 'An older action';
    stale!.actions = [];
    expect((await ingestBills(db, [stale!])).written).toBe(0);
    const detail = (await billDetail(db, BUDGET.id)) as { bill: { latest_action_text: string }; actions: unknown[] };
    expect(detail.bill.latest_action_text).toBe(BUDGET.latest_action_text);
    expect(detail.actions.length).toBeGreaterThan(0);
  });

  it('keeps the stored summary when a page comes without one', async () => {
    const db = testDb();
    await ingestBills(db, items([SIGNED]));
    const [item] = items([SIGNED]);
    delete item!.bill.abstract;
    item!.bill.title = `${SIGNED.title} (amended)`;
    await ingestBills(db, [{ bill: item!.bill }]);
    const detail = (await billDetail(db, SIGNED.id)) as { bill: { abstract: string | null; title: string } };
    expect(detail.bill.title).toMatch(/\(amended\)$/);
    expect(detail.bill.abstract).toBe(SIGNED.abstract);
  });

  it('marks filler and bills worth a prebuilt page', async () => {
    const db = testDb();
    await ingestBills(db, items());
    const flags = db.raw.prepare('select identifier, filler, notable from state_bills order by identifier').all();
    expect(flags).toEqual([
      { identifier: 'H 5700', filler: 0, notable: 1 },
      { identifier: 'HB 5283', filler: 0, notable: 0 },
      { identifier: 'HD 170', filler: 1, notable: 0 },
      { identifier: 'S 3236', filler: 0, notable: 1 },
    ]);
    expect(isNotable({ state: 'CT', latest_passage_date: null, latest_action_text: 'Public Act 26-12' })).toBe(true);
    expect(isNotable({ state: 'NY', latest_passage_date: '2026-01-01', latest_action_text: 'signed' })).toBe(false);
    expect(((await notableBills(db)) as { id: string }[]).map((b) => b.id).sort()).toEqual(
      [BUDGET.id, SIGNED.id].sort(),
    );
  });

  it('refuses an oversized or repeated batch', async () => {
    const db = testDb();
    const [one] = items([CT]);
    await expect(
      ingestBills(
        db,
        Array.from({ length: 51 }, () => one!),
      ),
    ).rejects.toThrow(/at most 50/);
    await expect(ingestBills(db, [one!, one!])).rejects.toThrow(/twice/);
  });
});

describe('reads', () => {
  it('lists a state without filler, newest action first, and searches everything', async () => {
    const db = testDb();
    await ingestBills(db, items());
    const browse = await listBills(db, { state: 'MA', session: MA_SESSION, limit: 10, offset: 0 });
    expect(browse.total).toBe(2);
    expect((browse.rows as { id: string }[]).map((b) => b.id)).toEqual(
      [BUDGET, SIGNED]
        .sort((a, b) => (b.latest_action_date ?? '').localeCompare(a.latest_action_date ?? ''))
        .map((b) => b.id),
    );
    // Substring search through the trigram index, case-insensitive.
    const fish = await listBills(db, { state: 'MA', session: MA_SESSION, q: 'FISH', limit: 10, offset: 0 });
    expect((fish.rows as { id: string }[]).map((b) => b.id)).toEqual([SIGNED.id]);
    // A filler bill is found by search, and a two-letter term scans.
    const hd = await listBills(db, { state: 'MA', session: MA_SESSION, q: 'HD', limit: 10, offset: 0 });
    expect((hd.rows as { id: string }[]).map((b) => b.id)).toEqual([FILLER.id]);
    const quote = await listBills(db, { state: 'MA', session: MA_SESSION, q: 'a "quoted" term', limit: 10, offset: 0 });
    expect(quote.total).toBe(0);
  });

  it('keeps a state’s sessions apart, though bill numbers repeat', async () => {
    const db = testDb();
    const next = items([SIGNED]).map((i) => ({
      bill: {
        ...i.bill,
        id: 'ocd-bill/00000000-0000-0000-0000-000000000195',
        session: '195th',
        title: 'An Act relative to fish, once more',
        latest_action_date: '2027-02-01',
      },
    }));
    await ingestBills(db, [...items(), ...next]);
    const ids = async (session: string, q?: string) =>
      ((await listBills(db, { state: 'MA', session, q, limit: 10, offset: 0 })).rows as { id: string }[]).map(
        (b) => b.id,
      );
    expect(await ids('195th')).toEqual([next[0]!.bill.id]);
    expect(await ids('195th', 'fish')).toEqual([next[0]!.bill.id]);
    expect(await ids(MA_SESSION, 'fish')).toEqual([SIGNED.id]);
    expect(await ids(MA_SESSION, 'S 3236')).toEqual([SIGNED.id]);
    // By number alone, both are returned, the later session's first.
    const same = (await billsByIdentifier(db, 'MA', ['S 3236', 'S3236'])) as { id: string }[];
    expect(same.map((b) => b.id)).toEqual([next[0]!.bill.id, SIGNED.id]);
    expect(((await coverage(db)).rows as { session: string }[]).map((c) => c.session)).toEqual([
      '2026',
      MA_SESSION,
      '195th',
    ]);
  });

  it('matches a bill number however it is typed, and only that bill', async () => {
    const db = testDb();
    const longer = items([SIGNED]).map((i) => ({
      bill: { ...i.bill, id: 'ocd-bill/00000000-0000-0000-0000-000000032360', identifier: 'S 32360', title: 'Another' },
    }));
    await ingestBills(db, [...items(), ...longer]);
    for (const q of ['S 3236', 's3236', 'S.3236', 'S-03236']) {
      const found = await listBills(db, { state: 'MA', session: MA_SESSION, q, limit: 10, offset: 0 });
      expect(
        (found.rows as { id: string }[]).map((b) => b.id),
        q,
      ).toEqual([SIGNED.id]);
      expect(found.total).toBe(1);
    }
  });

  it('answers lists and counts from the session indexes', () => {
    const db = testDb();
    const plan = (sql: string) =>
      db.raw
        .prepare(`explain query plan ${sql}`)
        .all()
        .map((r) => String(r.detail))
        .join('; ');
    const list = plan(
      "select id from state_bills where state = 'MA' and session = '194th' and filler = 0 order by latest_action_date desc nulls last, id asc limit 10",
    );
    expect(list).toContain('state_bills_session_latest_idx');
    expect(list).not.toContain('TEMP B-TREE');
    expect(plan('select state, session, count(*), max(updated_at) from state_bills group by state, session')).toContain(
      'COVERING INDEX state_bills_session_updated_idx',
    );
  });

  it('returns a bill with its sponsors, history and roll calls', async () => {
    const db = testDb();
    await ingestBills(db, items());
    const detail = (await billDetail(db, BUDGET.id)) as {
      bill: { subjects: string[] };
      sponsors: { is_primary: boolean }[];
      actions: { seq: number }[];
      votes: { id: string }[];
    };
    expect(detail.bill.subjects).toEqual(BUDGET.subjects);
    expect(detail.sponsors.length).toBe(fixture.sponsors.filter((s) => s.bill_id === BUDGET.id).length);
    expect(detail.actions.map((a) => a.seq)).toEqual(
      fixture.actions.filter((a) => a.bill_id === BUDGET.id).map((a) => a.seq),
    );
    expect(await billDetail(db, 'ocd-bill/00000000-0000-0000-0000-000000000000')).toBeNull();

    const vote = fixture.votes.find((v) => v.yes > 0)!;
    const names = ((await votePositions(db, vote.id)) as { name: string }[]).map((p) => p.name);
    expect(names.length).toBe(vote.yes + vote.no + vote.other);
    expect(names).toEqual([...names].sort());
  });

  it('reads followed bills by id and counts what each state holds', async () => {
    const db = testDb();
    await ingestBills(db, items());
    const rows = (await billsByIds(db, [CT.id, SIGNED.id, 'ocd-bill/missing'])) as { id: string }[];
    expect(rows.map((r) => r.id).sort()).toEqual([CT.id, SIGNED.id].sort());
    expect(await billsByIds(db, [CT.id], 'MA')).toEqual([]);
    const cov = (await coverage(db)).rows as { state: string; loaded: number }[];
    expect(cov.map((c) => [c.state, c.loaded])).toEqual([
      ['CT', 1],
      ['MA', 3],
    ]);
  });

  it('works out party unity from roll calls where the parties split', async () => {
    // Made-up roll calls (the recorded Senate votes have no legislator ids).
    const db = testDb();
    await ingestBills(db, items([CT]));
    const D = (n: number) => `ocd-person/00000000-0000-0000-0000-00000000000${n}`;
    const votes = [
      // Party line: Democrats yes, Republicans no. D1 votes with the party.
      { id: 'ocd-vote/00000000-0000-0000-0000-000000000001', d: ['yes', 'yes', 'yes'], r: ['no', 'no'] },
      // Party line again; D1 votes against the party.
      { id: 'ocd-vote/00000000-0000-0000-0000-000000000002', d: ['no', 'yes', 'yes'], r: ['no', 'no'] },
      // Both parties agree: not counted.
      { id: 'ocd-vote/00000000-0000-0000-0000-000000000003', d: ['yes', 'yes', 'yes'], r: ['yes', 'yes'] },
    ];
    await ingestBills(db, [
      {
        bill: items([CT])[0]!.bill,
        votes: votes.map((v) => ({
          vote: {
            id: v.id,
            state: 'CT',
            vote_date: '2026-05-01',
            motion: null,
            result: 'pass',
            chamber: 'lower',
            yes: 0,
            no: 0,
            other: 0,
          },
          positions: [
            ...v.d.map((option, i) => ({
              seq: i,
              person_id: D(i + 1),
              name: `D${i + 1}`,
              option,
              party: 'Democratic',
            })),
            ...v.r.map((option, i) => ({
              seq: 3 + i,
              person_id: D(i + 4),
              name: `R${i + 1}`,
              option,
              party: 'Republican',
            })),
          ],
        })),
      },
    ]);
    const record = (await legislator(db, D(1))) as { unity: unknown; votes: unknown[] };
    expect(record.unity).toEqual({ party_votes: 2, with_party: 1 });
    expect(record.votes).toHaveLength(3);
    expect(((await legislator(db, D(9))) as { unity: unknown }).unity).toBeNull();
  });
});

describe('fetch', () => {
  const TOKEN = 'x'.repeat(40);
  const ctx = { waitUntil: () => {} };
  const env = (extra: Partial<Env> = {}): Env => ({ DB: testDb(), INGEST_TOKEN: TOKEN, ...extra });
  const post = (path: string, body: unknown, token?: string) =>
    new Request(`https://data.example${path}`, {
      method: 'POST',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: JSON.stringify(body),
    });

  it('accepts writes only with the token', async () => {
    const e = env();
    expect((await worker.fetch(post('/v1/ingest/bills', { items: [] }), e, ctx)).status).toBe(401);
    expect((await worker.fetch(post('/v1/ingest/bills', { items: [] }, 'wrong'), e, ctx)).status).toBe(401);
    const ok = await worker.fetch(post('/v1/ingest/bills', { items: items() }, TOKEN), e, ctx);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { written: number }).written).toBeGreaterThan(0);
    // A short secret is never accepted, even when it matches.
    const weak = env({ INGEST_TOKEN: 'short' });
    expect((await worker.fetch(post('/v1/ingest/bills', { items: [] }, 'short'), weak, ctx)).status).toBe(401);
  });

  it('serves public reads as cacheable JSON and checks their parameters', async () => {
    const e = env();
    await ingestBills(e.DB, items());
    const res = await worker.fetch(
      new Request('https://data.example/v1/state-bills?state=MA&session=194th&limit=5'),
      e,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(((await res.json()) as { total: number }).total).toBe(2);

    for (const bad of [
      '/v1/state-bills?state=ma&session=194th',
      '/v1/state-bills?state=MA',
      '/v1/state-bills?state=MA&session=%27--',
      '/v1/state-bill?id=1',
      '/v1/state-bills?ids=x',
      '/v1/state-vote?id=',
    ]) {
      expect((await worker.fetch(new Request(`https://data.example${bad}`), e, ctx)).status, bad).toBe(400);
    }
    expect((await worker.fetch(new Request('https://data.example/nope'), e, ctx)).status).toBe(404);
    const put = new Request('https://data.example/v1/state-bills?state=MA', { method: 'PUT' });
    expect((await worker.fetch(put, e, ctx)).status).toBe(405);
  });

  it('limits reads per client', async () => {
    const seen = new Map<string, number>();
    const e = env({
      READ_LIMITER: {
        limit: async ({ key }) => {
          seen.set(key, (seen.get(key) ?? 0) + 1);
          return { success: seen.get(key)! <= 2 };
        },
      },
    });
    const get = (ip: string) =>
      worker.fetch(new Request('https://data.example/health', { headers: { 'cf-connecting-ip': ip } }), e, ctx);
    expect([(await get('1.1.1.1')).status, (await get('1.1.1.1')).status, (await get('1.1.1.1')).status]).toEqual([
      200, 200, 429,
    ]);
    expect((await get('1.1.1.1')).headers.get('retry-after')).toBe('60');
    expect((await get('2.2.2.2')).status).toBe(200);
  });
});

describe('cache key', () => {
  it('ignores parameters a read does not use, and their order', () => {
    const key = (q: string) => cacheKey(new URL(`https://data.example${q}`));
    expect(key('/v1/state-bills?q=water&state=MA&x=1')).toBe(key('/v1/state-bills?state=MA&q=water'));
    expect(key('/v1/coverage?bust=2')).toBe('https://data.example/v1/coverage');
    expect(key('/v1/state-bills?state=MA')).not.toBe(key('/v1/state-bills?state=CT'));
    expect(key('/v1/state-bills?state=MA&session=194th')).not.toBe(key('/v1/state-bills?state=MA&session=195th'));
  });
});
