import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PUBLIC_DATA_JOB,
  PublicDataClient,
  keptTargets,
  runJob,
  sendPublicData,
  type PublicDataCursor,
  type Sql,
} from '@civic/sync';
import { addFollowed, dropUnfollowed } from '../../workers/data/src/discussions.ts';
import worker from '../../workers/data/src/index.ts';
import { COPIED, tableOf } from '../../workers/data/src/tables.ts';
import { testDb } from '../../workers/data/test/sqlite.ts';
import { connect, reloadSeed } from './db.ts';

type Row = Record<string, unknown>;

const sql = connect() as unknown as Sql;
const TOKEN = 'test-token-that-is-long-enough-to-count-0123456789';
const d1 = testDb();
const env = { DB: d1, INGEST_TOKEN: TOKEN };
const ctx = { waitUntil: () => undefined };
/** Runs before the Worker answers, to change data in the middle of a send. */
let meanwhile: (() => Promise<unknown>) | undefined;
const client = new PublicDataClient({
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
const send = (c: PublicDataClient | undefined = client, now?: () => Date) =>
  runJob<PublicDataCursor>({
    sql,
    job: PUBLIC_DATA_JOB,
    timeLimitMs: 60_000,
    log: () => undefined,
    run: (run) => sendPublicData(run, c, now),
  });
const read = async (path: string): Promise<{ rows: Row[] }> => {
  const response = await worker.fetch(new Request(`https://data.test${path}`), env, ctx);
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return (await response.json()) as { rows: Row[] };
};
const queued = async () =>
  (await sql<{ item: string }[]>`select tab || ':' || key as item from private.public_data_queue order by 1`).map(
    (r) => r.item,
  );
const sorted = (rows: Row[]) =>
  rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1))))).sort();

beforeAll(async () => {
  await reloadSeed(connect());
  await sql`delete from public.sync_state where job = ${PUBLIC_DATA_JOB}`;
  await sql`delete from private.public_data_queue`;
  // Shapes the seed lacks: an outline, lists of numbers, money, a big id.
  await sql`
    insert into public.council_districts (city, district, name, geometry)
    values ('ma-boston', 1, 'District 1', extensions.st_geomfromtext(
      'MULTIPOLYGON(((-71.1 42.3, -71.0 42.3, -71.0 42.4, -71.1 42.4, -71.1 42.3)))', 4326))
    on conflict do nothing`;
  await sql`
    insert into public.local_operating_lines (city, fiscal_year, kind, seq, grp, label, amounts)
    values ('ma-worcester', 2027, 'revenue', 1, 'Taxes', 'Property "levy"', array[1234.5, 0, 98765432109.25])
    on conflict do nothing`;
  await sql`
    insert into public.town_budgets (state, town, fiscal_year, property_tax, mill_rate)
    values ('CT', 'BRISTOL', 2027, 100000000.10, 28.5) on conflict do nothing`;
  await sql`
    insert into public.state_sessions (state, identifier, name) values ('MA', '194th', '194th Legislature')
    on conflict do nothing`;
  await sql`
    insert into public.local_matter_actions (matter_id, seq, action_name)
    select m.id, n, 'Step ' || n from (select id from public.local_matters order by id limit 3) m, generate_series(101, 103) n`;
  await sql`select private.queue_all_public_data()`;
});
afterAll(async () => {
  await sql`delete from public.sync_state where job = ${PUBLIC_DATA_JOB}`;
  await sql.end();
});

describe('sync-public-data', () => {
  it('lists the same tables and columns on both sides', async () => {
    const theirs = await sql<{ tab: string; group_column: string; columns: string[] }[]>`
      select t.tab, t.group_column,
             (select array_agg(k order by k) from jsonb_object_keys(private.public_data_row(
                (select jsonb_object_agg(c.column_name, 1) from information_schema.columns c
                  where c.table_schema = 'public' and c.table_name = t.tab))) k) as columns
        from private.public_data_tables t order by t.tab`;
    expect(theirs.map((t) => t.tab)).toEqual([...COPIED].sort());
    for (const t of theirs) {
      const ours = tableOf(t.tab)!;
      expect({ tab: t.tab, group: ours.group, columns: [...ours.columns.keys()].sort() }).toEqual({
        tab: t.tab,
        group: t.group_column,
        columns: [...t.columns].sort(),
      });
      const stored = d1.raw.prepare(`select name from pragma_table_info('${t.tab}')`).all();
      // Council matters also have the number their search index uses.
      const extra = t.tab === 'local_matters' ? ['seq'] : [];
      expect(stored.map((c) => c.name).sort()).toEqual([...t.columns, ...extra].sort());
    }
  });

  it('finds a group whatever the type of its column', async () => {
    // A new type here needs a row of its own below.
    const types = await sql<{ type: string }[]>`
      select distinct format_type(a.atttypid, a.atttypmod) as type
        from private.public_data_tables t
        join pg_attribute a on a.attrelid = format('public.%I', t.tab)::regclass and a.attname = t.group_column
       order by 1`;
    expect(types.map((t) => t.type)).toEqual(['bigint', 'character(2)', 'date', 'text']);
    for (const [table, key] of [
      ['state_sessions', 'MA'],
      ['town_budgets', 'BRISTOL'],
    ] as const) {
      const [row] = await sql<{ n: number }[]>`
        select jsonb_array_length(private.public_data_rows(${table}, array[${key}]::text[])) as n`;
      expect(row!.n, table).toBe(1);
    }
  });

  it('waits in line without a data Worker', async () => {
    const run = await runJob({
      sql,
      job: PUBLIC_DATA_JOB,
      timeLimitMs: 1000,
      log: () => undefined,
      run: (r) => sendPublicData(r, undefined),
    });
    expect(run.status).toBe('ok');
    const [left] = await sql`select count(*)::int as n from private.public_data_tables where copied_at is null`;
    expect(left!.n).toBe(COPIED.length);
  });

  it('copies every table whole, and writes nothing when it is sent again', async () => {
    const first = await send();
    expect(first).toMatchObject({ status: 'ok' });
    expect(first.cursor?.compared).toBeTruthy();
    expect(await queued()).toEqual([]);
    let filled = 0;
    for (const name of COPIED) {
      const ours = await sql.unsafe<{ r: Row }[]>(
        `select private.public_data_row(to_jsonb(t)) as r from public.${name} t`,
      );
      const { rows } = await read(`/v1/t/${name}?limit=5000`);
      expect(sorted(rows), name).toEqual(sorted(ours.map((o) => o.r)));
      if (rows.length > 0) filled++;
    }
    expect(filled).toBeGreaterThan(8);

    await sql`select private.queue_all_public_data()`;
    expect(await send()).toMatchObject({ status: 'ok', rowsWritten: 0 });
  });

  it('learns what the syncs here must keep, and forgets what nobody follows', async () => {
    const kept = async () =>
      (await sql<{ id: string }[]>`select target_id as id from private.kept_targets order by 1`).map((r) => r.id);
    const bill = { type: 'bill', id: '119-hr-1' };
    d1.raw
      .exec(`insert or ignore into bills (id, congress, bill_type, number, title, status) values ('119-hr-1', 119, 'hr', 1, 'x', 'introduced');
      insert or ignore into members (bioguide_id, name) values ('Z000001', 'x')`);
    await addFollowed(d1, [bill, { type: 'member', id: 'Z000001' }]);
    expect((await send()).status).toBe('ok');
    expect(await kept()).toEqual(['119-hr-1', 'Z000001']);
    expect([...(await keptTargets(sql, 'member'))]).toContain('Z000001');
    expect([...(await keptTargets(sql, 'member', ['Z000002']))]).toEqual([]);
    d1.raw.exec('update followed_targets set named_at = 0');
    await addFollowed(d1, [bill]);
    await dropUnfollowed(d1, Date.now());
    await send();
    expect(await kept()).toEqual(['119-hr-1']);
  });

  it('still sends the data, keeps the old list and says so when that list can’t be read', async () => {
    const before = await sql`select * from private.kept_targets order by 1, 2`;
    const broken = Object.create(client, {
      kept: { value: () => Promise.reject(new Error('no list')) },
    }) as PublicDataClient;
    await sql`update public.state_sessions set name = name || ' (renamed)' where state = 'MA' and identifier = '194th'`;
    expect(await queued()).toHaveLength(1);
    expect(await send(broken)).toMatchObject({ status: 'error', reason: expect.stringContaining('no list') });
    expect(await queued()).toEqual([]);
    expect(await sql`select * from private.kept_targets order by 1, 2`).toEqual(before);
  });

  it('answers the budget views as Supabase does', async () => {
    for (const view of ['state_budget_totals', 'state_budget_accounts']) {
      await sql`
        insert into public.state_budget_lines (state, fiscal_year, account, department, account_name, cabinet, enacted, total_enacted, spent)
        values ('MA', 2027, '1000-0001', 'A dept', 'Office', 'Cabinet A', 10, 10, 1),
               ('MA', 2027, '1000-0001', 'B dept', 'Office', 'Cabinet B', 20, 20.5, 1),
               ('MA', 2027, '1000-0002', 'C dept', 'Other', 'Cabinet B', 5, 5, 5)
        on conflict do nothing`;
      await send();
      const theirs = await sql.unsafe<{ r: Row }[]>(`select to_jsonb(v) as r from public.${view} v`);
      expect(theirs.length).toBeGreaterThan(0);
      expect(sorted((await read(`/v1/t/${view}?limit=5000`)).rows), view).toEqual(sorted(theirs.map((t) => t.r)));
    }
  });

  it('sends only what changed, deleted rows included', async () => {
    const [m] = await sql<{ id: string; n: number }[]>`
      select matter_id as id, count(*)::int as n from public.local_matter_actions group by 1 having count(*) > 1 limit 1`;
    await sql`update public.local_matters set synced_at = now()`;
    expect(await queued()).toEqual([]);
    await sql`update public.local_matters set status = 'Test status' where id = ${m!.id}`;
    await sql`delete from public.local_matter_actions where matter_id = ${m!.id} and seq =
      (select max(seq) from public.local_matter_actions where matter_id = ${m!.id})`;
    expect(await queued()).toEqual([`local_matter_actions:${m!.id}`, `local_matters:${m!.id}`]);
    expect(await send()).toMatchObject({ status: 'ok', rowsWritten: 2 });
    const id = encodeURIComponent(m!.id);
    expect((await read(`/v1/t/local_matters?id=eq.${id}&select=status`)).rows).toEqual([{ status: 'Test status' }]);
    expect((await read(`/v1/t/local_matter_actions?matter_id=eq.${id}`)).rows).toHaveLength(m!.n - 1);
  });

  it('keeps a change made while its row was being sent', async () => {
    const [m] = await sql<{ id: string }[]>`select id from public.local_matters order by id limit 1`;
    await sql`update public.local_matters set status = 'one' where id = ${m!.id}`;
    // The row is read before the request, so this change misses it.
    meanwhile = () => sql`update public.local_matters set status = 'two' where id = ${m!.id}`;
    await send();
    expect((await read(`/v1/t/local_matters?id=eq.${m!.id}&select=status`)).rows).toEqual([{ status: 'two' }]);
    expect(await queued()).toEqual([]);
  });

  it('fails when D1 has other rows, and repairs', async () => {
    d1.raw.exec('delete from local_officials');
    const tomorrow = () => new Date(Date.now() + 86_400_000);
    const run = await send(client, tomorrow);
    expect(run.status).toBe('error');
    const [state] = await sql<{ last_error: string }[]>`
      select last_error from public.sync_state where job = ${PUBLIC_DATA_JOB}`;
    expect(state!.last_error).toMatch(/D1 differs.*local_officials: \d+ here, 0 in D1/);
    await sql`select private.queue_all_public_data()`;
    expect(await send(client, tomorrow)).toMatchObject({ status: 'ok' });
  });

  it('searches council matters and counts the menus as Supabase does', async () => {
    const [m] = await sql<{ city: string; title: string }[]>`
      select city, title from public.local_matters where title ~ '[a-z]{7}' order by id limit 1`;
    const word = /[a-z]{7,}/.exec(m!.title)![0];
    const ours = (await read(`/v1/local-matters?city=${m!.city}&q=${word}&limit=50`)) as unknown as {
      rows: Row[];
      total: number;
      types: { value: string; count: number }[];
    };
    const theirs = await sql<{ id: string }[]>`select id from public.search_local_matters(${m!.city}, ${word}, 200)`;
    expect(ours.rows.map((r) => r.id).sort()).toEqual(theirs.map((r) => r.id).sort());
    const facets = await sql<{ value: string; n: number }[]>`
      select value, n from public.local_matter_facets(${m!.city}, null, null, null, ${word}) where facet = 'type'`;
    const byValue = (a: { value: string }, b: { value: string }) => (a.value < b.value ? -1 : 1);
    expect([...ours.types].sort(byValue)).toEqual(facets.map((f) => ({ value: f.value, count: f.n })).sort(byValue));
  });
});
