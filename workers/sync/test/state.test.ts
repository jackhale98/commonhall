/** The state job on D1, against the same stand-in for Open States as on Postgres (supabase/tests/states.test.ts). */
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeOpenStates } from '../../../supabase/tests/fake-open-states.ts';
import type { StateCursor } from '../../../packages/sync/src/state/sync-state.ts';
import { cleanUp } from '../../data/src/discussions.ts';
import { FIRST_OWN_EVENT, handOver, jobStatus } from '../../data/src/jobs.ts';
import { ingestPublic } from '../../data/src/public-ingest.ts';
import { put, testDb } from '../../data/test/sqlite.ts';
import { runJob } from '../src/jobs.ts';
import { stateJob } from '../src/state.ts';

let db: ReturnType<typeof testDb>;
let api: FakeOpenStates;
const all = (sql: string) =>
  db.raw
    .prepare(sql)
    .all()
    .map((r) => ({ ...r }));
const one = (sql: string) => all(sql)[0];
const env = (key = 'k') => ({ DB: db, OPENSTATES_API_KEY: key });
const cursor = () => JSON.parse(one('select cursor from sync_jobs')!.cursor as string) as StateCursor;

const run = (at = '2026-10-08T07:22:00Z', states = ['TX', 'CA'], perRun = 200) =>
  runJob(db, 'state', {
    ...stateJob(env(), {
      fetch: api.fetch,
      minIntervalMs: 0,
      sleep: async () => undefined,
      states,
      now: () => new Date(at),
    }),
    perRun,
  });

beforeEach(async () => {
  db = testDb();
  api = new FakeOpenStates();
  await run();
  expect(await handOver(db, { job: 'state', cursor: {} })).toEqual({ moved: true });
});

describe('state bills on D1', () => {
  it('loads each session, then only what changed, with an event for each change', async () => {
    api.addBills('tx', 45);
    expect(await run()).toBe('ok');
    expect(one("select count(*) as n from state_bills where state = 'TX'")).toEqual({ n: 45 });
    expect(all('select * from feed_events')).toEqual([]);
    expect(cursor().bills!.TX!.filled).toBe(true);

    const moved = api.bills.tx![4]!;
    moved.latest_action_description = 'Passed the House';
    moved.latest_action_date = '2026-10-07';
    moved.updated_at = '2026-10-07T23:00:00.000000+00:00';
    api.addBills('tx', 1, 46, () => '2026-10-07T23:30:00.000000+00:00');
    api.requests.length = 0;
    await run('2026-10-09T07:22:00Z');
    expect(api.requests.filter((u) => /state%3Atx/.test(u.search))).toHaveLength(1);
    const events = all('select id, kind, target_id, member_id, occurred_at, summary from feed_events order by kind');
    expect(events).toEqual([
      expect.objectContaining({
        kind: 'action',
        target_id: 'ocd-bill/tx-5',
        summary: 'TX HB 5: Passed the House',
        occurred_at: '2026-10-07T12:00:00+00:00',
      }),
      expect.objectContaining({ kind: 'new_bill', target_id: 'ocd-bill/tx-46', member_id: 'ocd-person/tx-2' }),
    ]);
    expect(events.map((e) => e.id).sort()).toEqual([FIRST_OWN_EVENT, FIRST_OWN_EVENT + 1]);
  });

  it('does not repeat an event Supabase already sent, and keeps its own when that copy changes', async () => {
    api.addBills('tx', 3);
    await run();
    const change = (i: number, text: string) =>
      Object.assign(api.bills.tx![i]!, {
        latest_action_description: text,
        latest_action_date: '2026-10-07',
        updated_at: `2026-10-07T23:00:0${i}.000000+00:00`,
      });
    change(0, 'Passed the House');
    await run('2026-10-09T07:22:00Z');
    // As if that one had come from Supabase just before the job moved.
    db.raw.exec('update feed_events set id = 7');
    db.raw.exec(
      "update state_bills set latest_action_text = 'Filed', updated_at = '2026-01-01' where id = 'ocd-bill/tx-1'",
    );
    change(0, 'Passed the House');
    change(1, 'Referred');
    await run('2026-10-10T07:22:00Z');
    expect(all('select id, target_id from feed_events order by id')).toEqual([
      { id: 7, target_id: 'ocd-bill/tx-1' },
      { id: FIRST_OWN_EVENT, target_id: 'ocd-bill/tx-2' },
    ]);
    // Supabase drops its event (180 days); ours isn't in what it sends.
    await ingestPublic(db, { tables: { feed_events: { groups: ['7'], rows: [] } } } as never);
    expect(all('select id from feed_events')).toEqual([{ id: FIRST_OWN_EVENT }]);
    // Our own go after the same time.
    await cleanUp(db);
    expect(all('select id from feed_events')).toHaveLength(1);
    db.raw.exec("update feed_events set occurred_at = '2020-01-01T12:00:00+00:00'");
    await cleanUp(db);
    expect(all('select id from feed_events')).toEqual([]);
  });

  it('keeps histories and roll calls with parties for the first-class states, and writes only differences', async () => {
    api.sessions = { ma: '194' };
    api.bills = { ma: [] };
    api.addBills('ma', 2);
    const ma = api.bills.ma![0]!;
    ma.votes = [
      {
        id: 'ocd-vote/ma-1',
        motion_text: 'Passage',
        start_date: '2026-06-01',
        result: 'pass',
        organization: { classification: 'lower' },
        counts: [{ option: 'yes', value: 1 }],
        votes: [{ option: 'yes', voter_name: 'd1', voter: { id: 'ocd-person/d1', name: 'd1' } }],
      },
    ];
    put(db, 'state_legislators', { id: 'ocd-person/d1', party: 'Democratic', state: 'MA', offices: '[]', links: '[]' });
    expect(await run(undefined, ['MA'])).toBe('ok');
    expect(all('select name, party from state_vote_positions')).toEqual([{ name: 'd1', party: 'Democratic' }]);
    expect(all(`select seq from state_bill_actions where bill_id = '${ma.id}'`)).toHaveLength(2);
    ma.updated_at = '2026-10-07T23:00:00.000000+00:00';
    await run('2026-10-09T07:22:00Z', ['MA']);
    expect(one('select rows_written from sync_jobs')).toEqual({ rows_written: 1 });
  });

  it('keeps the old session when a new one starts', async () => {
    api.addBills('tx', 3);
    await run();
    api.sessions.tx = '90';
    api.bills.tx = [];
    api.addBills('tx', 2, 100);
    db.raw.exec(`update sync_jobs set cursor = json_set(cursor, '$.sessionsCheckedAt', '2026-01-01T00:00:00Z')`);
    await run();
    expect(all("select session, count(*) as n from state_bills where state = 'TX' group by session")).toEqual([
      { session: '89', n: 3 },
      { session: '90', n: 2 },
    ]);
    expect(all("select identifier from state_sessions where state = 'TX' order by identifier")).toHaveLength(2);
  });

  it('reads first the states whose bills people follow', async () => {
    api.addBills('tx', 3);
    api.addBills('ca', 3);
    await run();
    const firstState = async (at: string) => {
      api.requests.length = 0;
      await run(at);
      return /state%3A(\w\w)/.exec(api.requests.find((u) => u.pathname === '/bills')!.search)![1];
    };
    put(db, 'followed_targets', { target_type: 'state_bill', target_id: 'ocd-bill/tx-1' });
    expect(await firstState('2026-10-09T07:22:00Z')).toBe('tx');
    db.raw.exec("update followed_targets set target_id = 'ocd-bill/ca-1'");
    expect(await firstState('2026-10-10T07:22:00Z')).toBe('ca');
  });

  it('reports the newest change and how many bills it holds of each state’s', async () => {
    api.addBills('tx', 45);
    await run();
    const { status, coverage } = await jobStatus(db);
    expect(status).toEqual([
      expect.objectContaining({ kind: 'job', name: 'state', problem: null, last_ok: expect.any(String) }),
      expect.objectContaining({ kind: 'data', name: 'state-bills', newest: expect.stringMatching(/^2026-/) }),
    ]);
    expect(coverage).toContainEqual(expect.objectContaining({ source: 'state-bills:TX', held: 45, expected: 45 }));
  });
});

describe('running a job on D1', () => {
  it('waits until Supabase hands the job over, and only when it has its key', async () => {
    db = testDb();
    expect(await runJob(db, 'state', stateJob(env('')))).toBe('missing');
    // Supabase keeps the job, and nothing is reported from here.
    expect(await handOver(db, { job: 'state', cursor: { a: 1 } })).toEqual({ moved: false });
    expect(await run()).toBe('waiting');
    expect((await jobStatus(db)).status).toEqual([]);
    // Ready some hours ago, then silent: not handed over either.
    db.raw.exec('update sync_jobs set ready_at = ready_at - 11000');
    expect(await handOver(db, { job: 'state', cursor: { a: 1 } })).toEqual({ moved: false });
    await run();
    expect(await handOver(db, { job: 'state', cursor: { a: 1 }, used: { openstates: 9 } })).toEqual({ moved: true });
    // Offered again (the answer was lost): still moved, with the first cursor and count.
    expect(await handOver(db, { job: 'state', cursor: { b: 1 }, used: { openstates: 9 } })).toEqual({ moved: true });
    expect(cursor()).toEqual({ a: 1 });
    expect(all('select api, requests from api_usage')).toEqual([{ api: 'openstates', requests: 9 }]);
    await expect(handOver(db, { job: 'toString', cursor: {} })).rejects.toThrow('unknown job');
  });

  it('records a failure with its reason, keeps what was read, and goes on from there', async () => {
    api.addBills('tx', 45);
    const answer = api.fetch;
    api.fetch = async (input, init) =>
      api.requests.length >= 2 ? new Response('slow down', { status: 429 }) : answer(input, init);
    expect(await run()).toBe('error');
    expect(one('select count(*) as n from state_bills')).toEqual({ n: 20 });
    const [job] = (await jobStatus(db, true)).status;
    expect(job).toMatchObject({ problem: 'last run failed', error: expect.stringContaining('429') });
    expect((await jobStatus(db)).status[0]).not.toHaveProperty('error');
    api.fetch = answer;
    expect(await run()).toBe('ok');
    expect(one('select count(*) as n from state_bills')).toEqual({ n: 45 });
    expect((await jobStatus(db)).status[0]!.problem).toBeNull();
  });

  it('stays within a day’s requests', async () => {
    api.addBills('tx', 100);
    const day = new Date().toISOString().slice(0, 10);
    db.raw.exec(`insert into api_usage values ('openstates', '${day}', 373) on conflict do update set requests = 373`);
    api.requests.length = 0;
    await run();
    expect(api.requests).toHaveLength(2);
    expect(one('select requests from api_usage')).toEqual({ requests: 375 });
    await run();
    expect(api.requests).toHaveLength(2);
  });

  it('never runs twice at once, and takes over from a run that died', async () => {
    const later = Math.floor(Date.now() / 1000) + 60;
    db.raw.exec(`update sync_jobs set locked_by = 'x', locked_until = ${later}`);
    expect(await run()).toBe('locked');
    db.raw.exec(`update sync_jobs set locked_until = ${later - 120}`);
    expect(await run()).toBe('ok');
    expect(one('select locked_by, locked_until from sync_jobs')).toEqual({ locked_by: null, locked_until: 0 });
  });

  it('says when a job is late, died, or never succeeded', async () => {
    const now = Math.floor(Date.now() / 1000);
    const problem = async (set: string) => {
      db.raw.exec(
        `update sync_jobs set started_at = null, succeeded_at = null, failed_at = null, handed_over_at = ${now}`,
      );
      db.raw.exec(`update sync_jobs set ${set}`);
      return (await jobStatus(db)).status[0]!.problem;
    };
    expect(await problem('error = null')).toBeNull();
    expect(await problem(`handed_over_at = ${now - 11_000}`)).toBe('has never succeeded');
    expect(await problem(`succeeded_at = ${now - 10_000}`)).toBeNull();
    expect(await problem(`succeeded_at = ${now - 11_000}`)).toBe('overdue');
    expect(await problem(`started_at = ${now - 4000}, succeeded_at = ${now - 5000}`)).toBe(
      'last run stopped without finishing',
    );
  });
});
