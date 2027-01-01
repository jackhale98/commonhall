import { beforeEach, describe, expect, it } from 'vitest';
import worker, { cacheKey } from '../src/index.ts';
import { listValues } from '../src/public-read.ts';
import { COPIED, tableOf } from '../src/tables.ts';
import { testDb } from './sqlite.ts';

const TOKEN = 'test-token-that-is-long-enough-to-count-0123456789';
let env: { DB: ReturnType<typeof testDb>; INGEST_TOKEN: string };
const ctx = { waitUntil: () => undefined };
const get = (path: string) => worker.fetch(new Request(`https://data.test${path}`), env, ctx);
const body = async <T = { rows: Record<string, unknown>[] }>(path: string) => (await (await get(path)).json()) as T;
const post = (tables: unknown, token = TOKEN) =>
  worker.fetch(
    new Request('https://data.test/v1/ingest/public', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ tables }),
    }),
    env,
    ctx,
  );

/** A row with every column of its table, empty but for what is given. */
const row = (table: string, given: Record<string, unknown>) => ({
  ...Object.fromEntries([...tableOf(table)!.columns.keys()].map((c) => [c, null])),
  ...given,
});
const matter = (n: number, given: Record<string, unknown> = {}) =>
  row('local_matters', {
    id: `ma-boston-${n}`,
    city: 'ma-boston',
    matter_id: n,
    file_number: `2026-${String(n).padStart(4, '0')}`,
    title: `Matter ${n}`,
    type: 'Order',
    status: 'Filed',
    latest_action_date: `2026-01-${String(n).padStart(2, '0')}`,
    ...given,
  });
const person = (id: string, given: Record<string, unknown> = {}) =>
  row('state_legislators', {
    id,
    name: id,
    state: 'MA',
    chamber: 'upper',
    current: true,
    offices: [],
    links: [],
    ...given,
  });

beforeEach(async () => {
  env = { DB: testDb(), INGEST_TOKEN: TOKEN };
  const matters = [
    matter(1, { title: 'Order for a hearing on bike lanes' }),
    matter(2, { title: 'Budget hearing', type: 'Consent Agenda Resolution' }),
    matter(3, { title: 'Hearing on the parks report', status: 'Passed' }),
    matter(4, { title: 'Parks naming', type: null, latest_action_date: null }),
  ];
  const response = await post({
    local_matters: { groups: matters.map((m) => m.id), rows: matters },
    local_matter_sponsors: {
      groups: ['ma-boston-1'],
      rows: [{ matter_id: 'ma-boston-1', official_id: 'ma-boston-7', name: 'A. Person', sequence: 1 }],
    },
    state_legislators: {
      groups: ['b', 'a', 'c'],
      rows: [
        person('b', { name: "Ana 100% O'Neil", party: 'Democratic' }),
        person('a', { name: 'Bo Li', offices: [{ name: 'Office', voice: '1' }], current: false }),
        person('c', { name: 'Cy', district: 'A, "B"', party: 'Republican' }),
      ],
    },
  });
  expect(response.status).toBe(200);
});

describe('public tables: writes', () => {
  it('need the token, a known table, whole rows and their own group', async () => {
    expect((await post({}, 'nope')).status).toBe(401);
    const bad = async (tables: unknown) => {
      const response = await post(tables);
      return [response.status, ((await response.json()) as { error: string }).error];
    };
    expect(await bad({ members: { groups: ['x'], rows: [] } })).toEqual([400, 'members: not a copied table']);
    expect(await bad({ sqlite_master: { groups: ['x'], rows: [] } })).toEqual([
      400,
      'sqlite_master: not a copied table',
    ]);
    expect((await bad({ local_matters: { groups: ['x'], rows: [matter(9)] } }))[1]).toMatch(/outside the groups/);
    const { title: _, ...untitled } = matter(9);
    expect(await bad({ local_matters: { groups: [untitled.id], rows: [untitled] } })).toEqual([
      400,
      'local_matters: rows lack title',
    ]);
  });

  it('replace a group whole and write only what differs', async () => {
    const actions = (...seqs: number[]) => ({
      local_matter_actions: {
        groups: ['ma-boston-1'],
        rows: seqs.map((seq) =>
          row('local_matter_actions', { matter_id: 'ma-boston-1', seq, action_name: `Step ${seq}` }),
        ),
      },
    });
    const written = async (tables: unknown) => ((await (await post(tables)).json()) as { written: number }).written;
    expect(await written(actions(1, 2, 3))).toBe(3);
    expect(await written(actions(1, 2, 3))).toBe(0);
    expect(await written(actions(1, 3))).toBe(1);
    expect((await body('/v1/t/local_matter_actions?select=seq')).rows).toEqual([{ seq: 1 }, { seq: 3 }]);
    expect(await written({ local_matter_actions: { groups: ['ma-boston-1'], rows: [] } })).toBe(2);
  });

  it('split a large group so no value passes the limit', async () => {
    const rows = Array.from({ length: 300 }, (_, i) =>
      row('local_committees', { id: `c${i}`, city: 'x', slug: `c${i}`, name: 'x', description: 'y'.repeat(9000) }),
    );
    const groups = rows.map((_, i) => `c${i}`);
    for (const written of [300, 0]) {
      const response = await post({ local_committees: { groups, rows } });
      expect(await response.json()).toEqual({ written });
    }
  });
});

describe('public tables: reads', () => {
  it('filter, order and page', async () => {
    const ids = async (query: string) =>
      (await body(`/v1/t/state_legislators?select=id&${query}`)).rows.map((r) => r.id);
    expect(await ids('')).toEqual(['a', 'b', 'c']);
    expect(await ids('current=eq.true&order=name.desc')).toEqual(['c', 'b']);
    // Nulls where Postgres puts them: last going up, first going down.
    expect(await ids('order=party')).toEqual(['b', 'c', 'a']);
    expect(await ids('order=party.desc')).toEqual(['a', 'c', 'b']);
    expect(await ids('order=party.desc.nullslast')).toEqual(['c', 'b', 'a']);
    expect(await ids('party=is.null')).toEqual(['a']);
    expect(await ids('party=not.is.null&id=neq.b')).toEqual(['c']);
    expect(await ids(`district=${encodeURIComponent('in.("A, \\"B\\"",x)')}`)).toEqual(['c']);
    expect(await ids('id=not.in.(a,c)')).toEqual(['b']);
    expect(await ids(`name=${encodeURIComponent('ilike.*100%*neil*')}`)).toEqual(['b']);
    expect(await ids(`name=${encodeURIComponent('ilike.*_*')}`)).toEqual([]);
    expect(await ids('limit=1&offset=1')).toEqual(['b']);
  });

  it('give lists and yes-or-no values back as they were', async () => {
    const [bo] = (await body('/v1/t/state_legislators?id=eq.a')).rows;
    expect(bo).toMatchObject({ offices: [{ name: 'Office', voice: '1' }], links: [], current: false });
  });

  it('refuse anything not on the list', async () => {
    const status = async (path: string) => (await get(path)).status;
    expect(await status('/v1/t/sqlite_master')).toBe(404);
    expect(await status('/v1/t/__proto__')).toBe(404);
    expect(await status('/v1/t/local_matters_fts')).toBe(404);
    for (const query of [
      'select=seq',
      'select=id,count(*)',
      'select=id;drop table members',
      'order=id;drop',
      'order=seq',
      'x=eq.1',
      'id=like.a',
      'current=eq.maybe',
      'offices=eq.[]',
      `name=ilike.${'x'.repeat(51)}`,
      'limit=-1',
      `id=in.(${Array.from({ length: 201 }, (_, i) => i).join(',')})`,
      'id=in.a',
    ])
      expect(await status(`/v1/t/state_legislators?${query}`), query).toBe(400);
    expect(await status(`/v1/t/state_legislators?id=eq.${encodeURIComponent("a' or '1'='1")}`)).toBe(200);
    expect((await body(`/v1/t/state_legislators?id=eq.${encodeURIComponent("a' or '1'='1")}`)).rows).toEqual([]);
  });

  it('every listed table answers', async () => {
    for (const name of [...COPIED, 'members', 'state_bill_coverage', 'state_budget_totals', 'state_budget_accounts'])
      expect((await get(`/v1/t/${name}?limit=1`)).status, name).toBe(200);
  });

  it('cache under one address per question, and never a refused one', () => {
    const key = (query: string) => cacheKey(new URL(`https://data.test/v1/t/state_legislators?${query}`));
    expect(key('state=eq.MA&select=id')).toBe(key('select=id&state=eq.MA'));
    expect(key('x=1&select=id')).not.toBe(key('select=id'));
    expect(key('x=1&select=id')).toBe(key('y=2&select=id'));
  });

  it('read a list as PostgREST does', () => {
    expect(listValues('(a, "b, c",d)')).toEqual(['a', 'b, c', 'd']);
    expect(listValues('("say \\"hi\\"")')).toEqual(['say "hi"']);
  });
});

describe('council matters', () => {
  interface Answer {
    rows: { id: string }[];
    total: number;
    types: { value: string; count: number }[];
    statuses: { value: string; count: number }[];
  }
  const ask = async (query: string) => {
    const a = await body<Answer>(`/v1/local-matters?city=ma-boston&${query}`);
    return { ...a, ids: a.rows.map((r) => Number(r.id.slice(10))) };
  };
  const HIDDEN = `exclude=${encodeURIComponent('Consent Agenda Resolution')}`;

  it('lists the newest first, with the counts for the menus', async () => {
    const all = await ask(HIDDEN);
    expect(all.ids).toEqual([3, 1, 4]);
    expect(all.total).toBe(3);
    expect(all.types).toEqual([
      { value: 'Order', count: 2 },
      { value: 'Consent Agenda Resolution', count: 1 },
    ]);
    expect(all.statuses).toEqual([
      { value: 'Filed', count: 2 },
      { value: 'Passed', count: 1 },
    ]);
    expect((await ask('type=Order&status=Passed')).ids).toEqual([3]);
    expect((await ask('sponsor=ma-boston-7')).ids).toEqual([1]);
    expect(await ask(`${HIDDEN}&limit=1&offset=1`)).toMatchObject({ ids: [1], total: 3 });
  });

  it('searches by word, by the start of a word and by docket number', async () => {
    expect((await ask('q=hearings')).ids.sort()).toEqual([1, 2, 3]);
    expect((await ask('q=park')).ids.sort()).toEqual([3, 4]);
    expect((await ask('q=report+on+a+park')).ids).toEqual([3]);
    expect((await ask('q=the')).ids).toEqual([3]);
    expect((await ask('q=2026-0002')).ids).toEqual([2]);
    expect((await ask('q=Docket+%230003')).ids).toEqual([3]);
    expect((await ask('q=%22*%27')).ids).toEqual([]);
    expect((await ask('q=hearing&status=Passed')).total).toBe(1);
    expect((await get('/v1/local-matters')).status).toBe(400);
  });

  it('follows a changed title and a removed matter', async () => {
    await post({
      local_matters: { groups: ['ma-boston-1', 'ma-boston-3'], rows: [matter(1, { title: 'Snow removal' })] },
    });
    expect((await ask('q=snow')).ids).toEqual([1]);
    expect((await ask('q=bike')).ids).toEqual([]);
    expect((await ask('q=report')).ids).toEqual([]);
  });
});

describe('jobs that run on Cloudflare', () => {
  it('leave their tables to themselves once handed over, and say how they are doing', async () => {
    const session = { state: 'MA', identifier: '194th' };
    const sent = {
      state_sessions: { groups: ['MA'], rows: [row('state_sessions', { ...session, name: 'From Supabase' })] },
    };
    const secret = (path: string, token = TOKEN, about: unknown = { job: 'state', cursor: {}, used: {} }) =>
      worker.fetch(
        new Request(`https://data.test${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify(about),
        }),
        env,
        ctx,
      );
    const counts = async () =>
      (await (await secret('/v1/ingest/public-counts')).json()) as { counts: Record<string, number>; moved: string[] };
    await post(sent);
    expect(await counts()).toMatchObject({ counts: { state_sessions: 1 }, moved: [] });

    expect((await secret('/v1/ingest/hand-over', 'nope')).status).toBe(401);
    expect((await secret('/v1/ingest/hand-over', TOKEN, { job: 'state' })).status).toBe(400);
    env.DB.raw.exec("insert into sync_jobs (job, ready_at) values ('state', unixepoch())");
    expect(await (await secret('/v1/ingest/hand-over')).json()).toEqual({ moved: true });

    env.DB.raw.exec("update state_sessions set name = 'From Open States'");
    await post(sent);
    expect((await body('/v1/t/state_sessions')).rows).toEqual([expect.objectContaining({ name: 'From Open States' })]);
    const after = await counts();
    expect(after.moved.sort()).toEqual(['state_bill_counts', 'state_sessions']);
    expect(after.counts).not.toHaveProperty('state_sessions');

    env.DB.raw.exec("update sync_jobs set failed_at = unixepoch(), error = 'the reason'");
    const shown = await body<{ status: { problem: string }[] }>('/v1/status');
    expect(shown.status).toEqual([expect.objectContaining({ name: 'state', problem: 'last run failed' })]);
    expect(JSON.stringify(shown)).not.toContain('the reason');
    expect((await secret('/v1/ingest/status', 'nope')).status).toBe(401);
    expect(JSON.stringify(await (await secret('/v1/ingest/status')).json())).toContain('the reason');
  });
});
