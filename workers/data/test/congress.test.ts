import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import worker, { cacheKey } from '../src/index.ts';
import { ingestCongress, isMoving, type CongressBatch } from '../src/congress-ingest.ts';
import { likeness } from '../src/congress-read.ts';
import { testDb } from './sqlite.ts';

/**
 * Five bills as stored in Supabase on 2026-12-31, with three roll calls (the first 40
 * positions of each) and the members they name.
 */
const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/congress.json', import.meta.url), 'utf8'),
) as Required<CongressBatch>;
const TOKEN = 'test-token-that-is-long-enough-to-count-0123456789';
type Row = Record<string, unknown>;
const bill = (id: string) => fixture.bills.find((b) => b.id === id)!;
const copy = <T>(value: T): T => structuredClone(value);

/** Everything, in batches of an allowed size. */
async function ingestAll(db: ReturnType<typeof testDb>, { members, bills, votes } = copy(fixture)) {
  let written = 0;
  for (const batch of [{ members: members.slice(0, 100) }, { members: members.slice(100) }, { bills, votes }])
    written += (await ingestCongress(db, batch)).written;
  return written;
}

async function loaded() {
  const db = testDb();
  await ingestAll(db);
  const get = async (path: string) => {
    const response = await worker.fetch(
      new Request(`https://data.test${path}`),
      { DB: db },
      { waitUntil: () => undefined },
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, never> & { rows: Row[]; total: number },
    };
  };
  const ids = async (path: string) => (await get(path)).body.rows.map((r) => r.id);
  return { db, get, ids };
}

describe('Congress writes', () => {
  it('writes only what differs', async () => {
    const { db } = await loaded();
    expect(await ingestAll(db)).toBe(0);
    const changed = copy(fixture);
    changed.bills[0]!.actions.push({ text: 'Another step.' });
    changed.votes[0]!.positions[0]!.position = 'present';
    expect(await ingestAll(db, changed)).toBe(2);
  });

  it('drops a position the chamber withdrew, and only that', async () => {
    const { db, get } = await loaded();
    const [vote] = copy(fixture.votes);
    const gone = vote!.positions.pop()!;
    expect(await ingestCongress(db, { votes: [vote!] })).toEqual({ written: 1 });
    const { body } = await get(`/v1/vote?id=${vote!.vote.id as string}`);
    expect((body as unknown as { positions: Row[] }).positions.map((p) => p.member_id)).not.toContain(gone.member_id);
    expect((body as unknown as { positions: Row[] }).positions).toHaveLength(39);
  });

  it('refuses incomplete and oversized batches', async () => {
    const db = testDb();
    const { actions: _, ...partial } = copy(bill('119-s-5'));
    await expect(ingestCongress(db, { bills: [partial as never] })).rejects.toThrow(/bills/);
    await expect(
      ingestCongress(db, { members: Array.from({ length: 101 }, (_, i) => ({ bioguide_id: `A${i}`, name: 'x' })) }),
    ).rejects.toThrow(/at most 100/);
  });

  it('needs the token', async () => {
    const { db } = await loaded();
    const post = (path: string, token?: string) =>
      worker.fetch(
        new Request(`https://data.test${path}`, {
          method: 'POST',
          body: '{}',
          headers: token ? { authorization: `Bearer ${token}` } : {},
        }),
        { DB: db, INGEST_TOKEN: TOKEN },
        { waitUntil: () => undefined },
      );
    for (const path of ['/v1/ingest/congress', '/v1/ingest/congress-coverage']) {
      expect((await post(path)).status).toBe(401);
      expect((await post(path, 'wrong')).status).toBe(401);
      expect((await post(path, TOKEN)).status).toBe(200);
    }
  });

  it('marks a bill as moving when it was reported', () => {
    expect(isMoving({ status: 'in_committee', actions: [{ text: 'Referred to the Committee on Finance.' }] })).toBe(
      false,
    );
    expect(
      isMoving({ status: 'in_committee', actions: [{ text: 'Placed on the Union Calendar, Calendar No. 4.' }] }),
    ).toBe(true);
    expect(isMoving({ status: 'passed_house', actions: [] })).toBe(true);
  });
});

describe('Congress reads', () => {
  it('gives a bill page everything it shows', async () => {
    const { get } = await loaded();
    const { body } = await get('/v1/bill?id=119-s-5');
    const page = body as unknown as {
      bill: Row;
      sponsor: Row;
      actions: Row[];
      cosponsors: { member: Row }[];
      votes: Row[];
    };
    const s5 = bill('119-s-5');
    expect(page.bill).toMatchObject({ short_title: 'Laken Riley Act', status: 'law', summary_text: s5.summary_text });
    expect(page.sponsor.bioguide_id).toBe(s5.sponsor_id);
    expect(page.actions).toEqual(s5.actions);
    expect(page.cosponsors).toHaveLength((s5.cosponsors as unknown[]).length);
    expect(page.cosponsors.every((c) => c.member.name)).toBe(true);
    expect(page.votes.map((v) => v.bill_id)).toEqual(['119-s-5', '119-s-5']);
    expect((await get('/v1/bill?id=119-hr-9999')).status).toBe(404);
  });

  it('filters and sorts lists', async () => {
    const { ids, get } = await loaded();
    const every = await get('/v1/bills?congress=119');
    expect(every.body.total).toBe(5);
    const dates = every.body.rows.map((r) => r.latest_action_date as string);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(await ids('/v1/bills?congress=119&status=law')).toEqual(['119-s-5']);
    expect(
      (await ids('/v1/bills?congress=119&chamber=senate')).every((id) => /-s(res|jres|conres)?-/.test(id as string)),
    ).toBe(true);
    expect(await ids(`/v1/bills?sponsor=${bill('119-hres-5').sponsor_id as string}`)).toContain('119-hres-5');
    expect(await ids('/v1/bills?ids=119-s-5,119-hres-5,118-hr-1')).toHaveLength(2);
    expect((await get('/v1/bills?congress=119&limit=2&offset=4')).body).toMatchObject({ total: 5, rows: [{}] });
    expect(await ids('/v1/bills?congress=118')).toEqual([]);
    const party = fixture.members.find((m) => m.bioguide_id === bill('119-s-5').sponsor_id)!.party as string;
    expect(await ids(`/v1/bills?congress=119&party=${party}`)).toContain('119-s-5');
  });

  it('finds bills by number, words, the start of a word and a near spelling', async () => {
    const { ids } = await loaded();
    const first = async (q: string, rest = '') =>
      (await ids(`/v1/bills?congress=119${rest}&q=${encodeURIComponent(q)}`))[0];
    expect(await first('S. 5')).toBe('119-s-5');
    expect(await first('laken riley')).toBe('119-s-5');
    expect(await first('lak')).toBe('119-s-5');
    expect(await first('Lakin Rily')).toBe('119-s-5');
    expect(await first('haiti economic')).toBe('119-hr-6504');
    expect(await first('haiti economic', '&chamber=senate')).toBeUndefined();
    // Characters the index would read as commands.
    expect(await first('"laken" AND (riley* : -')).toBe('119-s-5');
    expect(await first('?!')).toBeUndefined();
    expect(await first('zzzzqqqq')).toBeUndefined();
  });

  it('keeps the search index in step with an edited title', async () => {
    const { db, ids } = await loaded();
    await ingestCongress(db, {
      bills: [{ ...copy(bill('119-s-5')), short_title: 'Renamed Act', title: 'Renamed', summary_text: null }],
    });
    expect(await ids('/v1/bills?congress=119&q=laken%20riley%20act')).toEqual([]);
    expect(await ids('/v1/bills?congress=119&q=renamed%20act')).toEqual(['119-s-5']);
  });

  it("lists members' votes and their positions on a bill", async () => {
    const { get } = await loaded();
    const [vote] = fixture.votes;
    const member = vote!.positions[0]!.member_id;
    const votes = await get(`/v1/member-votes?members=${member}`);
    const mine = fixture.votes.filter((v) => v.positions.some((p) => p.member_id === member));
    expect(votes.body.rows).toHaveLength(mine.length);
    expect(votes.body.rows.map((r) => r.vote_id)).toContain(vote!.vote.id);
    const on = await get(`/v1/bill-positions?id=${vote!.vote.bill_id as string}&members=${member}`);
    expect(on.body.rows).toEqual([
      { vote_id: vote!.vote.id, member_id: member, position: vote!.positions[0]!.position },
    ]);
  });

  it('gives the build whole bills that moved, or the ones it names', async () => {
    const { ids, get } = await loaded();
    const moving = await ids('/v1/congress/whole-bills?congress=119');
    expect(moving).toEqual(
      fixture.bills
        .filter(isMoving)
        .map((b) => b.id)
        .sort(),
    );
    expect(moving.length).toBeLessThan(5);
    expect(await ids(`/v1/congress/whole-bills?congress=119&after=${moving[0] as string}`)).toEqual(moving.slice(1));
    const quiet = fixture.bills.find((b) => !isMoving(b))!;
    const [row] = (await get(`/v1/congress/whole-bills?ids=${quiet.id as string}`)).body.rows;
    expect(row).toMatchObject({ actions: quiet.actions, subjects: quiet.subjects, committees: quiet.committees });
    expect(await ids('/v1/congress/bills?congress=119')).toHaveLength(5);
    expect((await get('/v1/votes?congress=119')).body.rows).toHaveLength(3);
  });

  it('refuses malformed questions', async () => {
    const { get } = await loaded();
    for (const path of [
      '/v1/bills',
      '/v1/bills?congress=abc',
      '/v1/bills?congress=119&party=X',
      '/v1/bills?congress=119&status=a%27b',
      '/v1/bills?ids=1',
      '/v1/bill',
      '/v1/bill?id=119-hr-1%27',
      '/v1/vote?id=nope',
      '/v1/member-votes',
      '/v1/member-votes?members=x',
      '/v1/congress/bills',
      '/v1/congress/member-stats?congress=1',
    ])
      expect((await get(path)).status, path).toBe(400);
  });

  it('caches by the parameters each read uses', () => {
    const key = (path: string) => cacheKey(new URL(`https://data.test${path}`));
    expect(key('/v1/bill?id=119-s-5&x=1')).toBe(key('/v1/bill?id=119-s-5'));
    expect(key('/v1/bills?congress=119&q=a')).not.toBe(key('/v1/bills?congress=119&q=b'));
  });

  it('answers page reads from an index', async () => {
    const { db } = await loaded();
    const plan = (sql: string) =>
      (db.raw.prepare(`explain query plan ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join('\n');
    expect(plan("select * from bills where id = 'x'")).toMatch(/SEARCH bills USING INDEX/);
    expect(plan("select * from votes where bill_id = 'x'")).toMatch(/SEARCH votes USING INDEX/);
    expect(plan("select * from bills where sponsor_id = 'x' order by latest_action_date desc")).toMatch(/SEARCH/);
    expect(
      plan('select id from bills where congress = 119 order by latest_action_date desc nulls last, id limit 25'),
    ).not.toMatch(/SCAN bills$/m);
    expect(plan("select * from vote_positions where member_id in ('x', 'y')")).toMatch(/SEARCH/);
  });
});

describe('likeness', () => {
  it('is 1 for the same word and falls with the difference', () => {
    expect(likeness('housing', ['fair', 'housing'])).toBe(1);
    expect(likeness('immigraton', ['immigration'])).toBeGreaterThan(0.8);
    expect(likeness('veterans', ['taxes'])).toBeLessThan(0.4);
  });
});
