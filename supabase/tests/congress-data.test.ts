import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CONGRESS_DATA_JOB,
  CongressDataClient,
  runJob,
  sendCongressData,
  type CongressDataCursor,
  type Sql,
} from '@civic/sync';
import worker from '../../workers/data/src/index.ts';
import { testDb } from '../../workers/data/test/sqlite.ts';
import { connect, reloadSeed } from './db.ts';

const sql = connect() as unknown as Sql;
const TOKEN = 'test-token-that-is-long-enough-to-count-0123456789';
const d1 = testDb();
const env = { DB: d1, INGEST_TOKEN: TOKEN };
const ctx = { waitUntil: () => undefined };
/** Runs before the Worker answers, to change data in the middle of a send. */
let meanwhile: (() => Promise<unknown>) | undefined;
const client = new CongressDataClient({
  baseUrl: 'https://data.test',
  token: TOKEN,
  sleep: async () => undefined,
  fetch: async (input, init) => {
    const hook = meanwhile;
    meanwhile = undefined;
    await hook?.();
    return worker.fetch(new Request(String(input), init as RequestInit), env, ctx);
  },
});
const send = (c: CongressDataClient | undefined = client, now?: () => Date) =>
  runJob<CongressDataCursor>({
    sql,
    job: CONGRESS_DATA_JOB,
    timeLimitMs: 60_000,
    log: () => undefined,
    run: (run) => sendCongressData(run, c, now),
  });
const get = async <T>(path: string): Promise<T> => {
  const response = await worker.fetch(new Request(`https://data.test${path}`), env, ctx);
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
};
const queued = async () =>
  (await sql<{ item: string }[]>`select kind || ':' || id as item from private.congress_queue order by 1`).map(
    (r) => r.item,
  );
type Row = Record<string, unknown>;

beforeAll(async () => {
  await reloadSeed(connect());
  await sql`delete from public.sync_state where job = ${CONGRESS_DATA_JOB}`;
  // The seed has no cosponsors: three for each of ten bills, one withdrawn.
  await sql`
    insert into public.bill_cosponsors (bill_id, member_id, sponsored_date, withdrawn_date, is_original)
    select b.id, m.bioguide_id, '2026-01-05', case when m.n = 3 then date '2026-02-01' end, m.n = 1
      from (select id from public.bills where congress = 119 order by id limit 10) b,
           (select bioguide_id, row_number() over (order by bioguide_id) as n from public.members limit 3) m`;
  await sql`select private.queue_all_congress()`;
});
afterAll(async () => {
  await sql`delete from public.sync_state where job = ${CONGRESS_DATA_JOB}`;
  await sql.end();
});

describe('sync-congress-data', () => {
  it('leaves changes queued without a data Worker', async () => {
    const before = await queued();
    expect(
      (
        await runJob({
          sql,
          job: CONGRESS_DATA_JOB,
          timeLimitMs: 1000,
          log: () => undefined,
          run: (r) => sendCongressData(r, undefined),
        })
      ).status,
    ).toBe('ok');
    expect(await queued()).toEqual(before);
  });

  it('copies everything once, and writes nothing when it is sent again', async () => {
    const first = await send();
    expect(first).toMatchObject({ status: 'ok' });
    expect(first.cursor?.compared).toBeTruthy();
    expect(await queued()).toEqual([]);
    const [bills] = await sql<{ n: number }[]>`select count(*)::int as n from public.bills`;
    expect(d1.raw.prepare('select count(*) as n from bills').get()).toEqual({ n: bills!.n });

    await sql`select private.queue_all_congress()`;
    expect(await send()).toMatchObject({ status: 'ok', rowsWritten: 0 });
    expect(await queued()).toEqual([]);
  });

  it('answers as Supabase does', async () => {
    const [vote] = await sql<{ id: string }[]>`select id from public.votes order by id limit 1`;
    const [voter] = await sql<{ member_id: string }[]>`
      select member_id from public.vote_positions group by 1 order by count(*) desc, 1 limit 1`;
    const member = voter!.member_id;

    const listed = await get<{ rows: Row[]; total: number }>('/v1/bills?congress=119&limit=200');
    const ours = await sql<Row[]>`
      select row_to_json(b) as row from (
        select id, congress, bill_type, number, title, short_title, introduced_date, latest_action_date,
               latest_action_text, status, sponsor_id, policy_area, law_number
          from public.bills where congress = 119 order by latest_action_date desc nulls last, id) b`;
    expect(listed.rows).toEqual(ours.map((r) => r.row));
    expect(listed.total).toBe(ours.length);

    const votes = await get<{ rows: Row[] }>(`/v1/member-votes?members=${member}&limit=100`);
    const theirs = await sql<Row[]>`
      select row_to_json(v) as row from (
        select member_id, vote_id, position, chamber, congress, roll_number, date, question, title, bill_id,
               bill_title, result, yea_total, nay_total
          from public.member_votes where member_id = ${member} order by date desc nulls last, vote_id desc) v`;
    expect(votes.rows.length).toBeGreaterThan(0);
    expect(votes.rows).toEqual(theirs.map((r) => r.row));

    const page = await get<{ positions: { member_id: string; member: Row }[] }>(`/v1/vote?id=${vote!.id}`);
    const positions = await sql`select 1 from public.vote_positions where vote_id = ${vote!.id}`;
    expect(page.positions).toHaveLength(positions.length);
    expect(page.positions[0]!.member).toMatchObject({ bioguide_id: page.positions[0]!.member_id });

    for (const view of ['member_vote_stats', 'member_party_unity', 'member_cosponsor_counts'])
      await sql.unsafe(`refresh materialized view public.${view}`);
    const stats = await get<Record<string, Row[]>>('/v1/congress/member-stats?congress=119');
    const key = (r: Row) => `${r.member_id} ${r.chamber} ${r.party}`;
    const sorted = (rows: Row[]) => rows.map((r) => ({ ...r })).sort((a, b) => key(a).localeCompare(key(b)));
    expect(sorted(stats.votes!)).toEqual(
      sorted(await sql<Row[]>`select * from public.member_vote_stats where congress = 119`),
    );
    expect(sorted(stats.unity!)).toEqual(
      sorted(await sql<Row[]>`select * from public.member_party_unity where congress = 119`),
    );
    expect(sorted(stats.cosponsored!)).toEqual(
      sorted(await sql<Row[]>`select member_id, cosponsored from public.member_cosponsor_counts where congress = 119`),
    );
  });

  it('gives a bill page its history, cosponsors and committees', async () => {
    const [bill] = await sql<{ id: string }[]>`
      select b.id from public.bills b join public.bill_cosponsors c on c.bill_id = b.id
       group by b.id order by count(*) desc limit 1`;
    const page = await get<{ bill: Row; actions: Row[]; cosponsors: { member: Row }[]; subjects: string[] }>(
      `/v1/bill?id=${bill!.id}`,
    );
    const n = async (table: string) =>
      (await sql.unsafe(`select 1 from public.${table} where bill_id = '${bill!.id}'`)).length;
    expect(page.actions).toHaveLength(await n('bill_actions'));
    expect(page.cosponsors).toHaveLength(await n('bill_cosponsors'));
    expect(page.cosponsors[0]!.member.name).toBeTruthy();
    expect(page.subjects).toHaveLength(await n('bill_subjects'));
    expect(page.bill).not.toHaveProperty('actions');
  });

  it('queues each kind of change once and sends it', async () => {
    const [b] = await sql<{ bill_id: string }[]>`select bill_id from public.bill_actions limit 1`;
    const [v] = await sql<{ vote_id: string }[]>`select vote_id from public.vote_positions order by 1 limit 1`;
    await sql`update public.bill_actions set text = text || ' (corrected)' where bill_id = ${b!.bill_id}`;
    await sql`update public.bills set short_title = 'Zebra Crossing Act' where id = ${b!.bill_id}`;
    await sql`delete from public.vote_positions where vote_id = ${v!.vote_id}
               and member_id = (select min(member_id) from public.vote_positions where vote_id = ${v!.vote_id})`;
    expect(await queued()).toEqual([`bill:${b!.bill_id}`, `vote:${v!.vote_id}`]);
    // The bill's row, and the withdrawn position.
    expect(await send()).toMatchObject({ status: 'ok', rowsWritten: 2 });
    const page = await get<{ actions: { text: string }[] }>(`/v1/bill?id=${b!.bill_id}`);
    expect(page.actions[0]!.text).toContain('(corrected)');
    for (const q of ['zebra', 'Zebra crossing', 'zeb', 'zebrra crosing']) {
      const found = await get<{ rows: { id: string }[] }>(`/v1/bills?congress=119&q=${encodeURIComponent(q)}`);
      expect(found.rows[0]?.id, q).toBe(b!.bill_id);
    }
  });

  it('keeps a change made while its item was being sent', async () => {
    const [b] = await sql<{ id: string }[]>`select id from public.bills order by id limit 1`;
    await sql`update public.bills set policy_area = 'First' where id = ${b!.id}`;
    const now = () => new Date('2030-01-01');
    meanwhile = () => sql`update public.bills set policy_area = 'Second' where id = ${b!.id}`;
    await send(client, now);
    expect((await get<{ bill: Row }>(`/v1/bill?id=${b!.id}`)).bill.policy_area).toBe('Second');
    expect(await queued()).toEqual([]);
  });

  it('never replaces a full record with one the trim thinned', async () => {
    await sql`insert into public.bills (id, congress, bill_type, number, title, status, actions_count)
              values ('117-hr-9001', 117, 'hr', 9001, 'Old', 'in_committee', 1)`;
    await sql`insert into public.bill_actions (bill_id, seq, action_date, text) values ('117-hr-9001', 1, '2022-01-03', 'Introduced')`;
    // Still waiting: the trim leaves it alone.
    await sql`select private.trim_past_congresses()`;
    expect(await sql`select 1 from public.bill_actions where bill_id = '117-hr-9001'`).toHaveLength(1);
    await send();
    await sql`select private.trim_past_congresses()`;
    expect(await sql`select 1 from public.bill_actions where bill_id = '117-hr-9001'`).toHaveLength(0);
    expect(await queued()).toContain('bill:117-hr-9001');
    expect(await send()).toMatchObject({ status: 'ok', rowsWritten: 0 });
    expect(await queued()).toEqual([]);
    expect((await get<{ actions: Row[] }>('/v1/bill?id=117-hr-9001')).actions).toHaveLength(1);
    await sql`delete from public.bills where id = '117-hr-9001'`;
    await sql`delete from private.congress_queue`;
  });

  it('fails when the counts differ, when a change waits too long, and when D1 is down', async () => {
    d1.raw.exec('delete from bills where id = (select id from bills where congress = 119 limit 1)');
    const wrong = await send(client, () => new Date('2031-01-01'));
    expect(wrong.status).toBe('error');
    expect(wrong.reason).toContain('119th bills');
    await sql`select private.queue_all_congress()`;
    expect(await send(client, () => new Date('2031-01-01'))).toMatchObject({ status: 'ok', rowsWritten: 1 });

    await sql`insert into private.congress_queue (kind, id, queued_at) values ('member', 'A000055', now() - interval '2 days')`;
    const down = new CongressDataClient({
      baseUrl: 'https://data.test',
      token: TOKEN,
      sleep: async () => undefined,
      fetch: async () => new Response('down', { status: 503 }),
    });
    expect((await send(down)).status).toBe('error');
    expect(await queued()).toEqual(['member:A000055']);
    await send();
    expect(await queued()).toEqual([]);
  });
});
