/** What people do on the site (docs/decisions.md §150): the feed, discussions and asking for one. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_REQUESTS_AN_HOUR, addFollowed, dropUnfollowed, saveDiscussion } from '../src/discussions.ts';
import worker from '../src/index.ts';
import { put, testDb } from './sqlite.ts';

const SITE = 'https://commonhall.org';
const TOKEN = 'test-token-that-is-long-enough-to-count-0123456789';
const ctx = { waitUntil: () => undefined };
let db: ReturnType<typeof testDb>;
let env: Parameters<typeof worker.fetch>[1];

beforeEach(() => {
  vi.useRealTimers();
  db = testDb();
  env = { DB: db, INGEST_TOKEN: TOKEN, SITE_ORIGIN: SITE };
});

const post = (path: string, body: unknown, origin = SITE) =>
  worker.fetch(
    new Request(`https://data.test${path}`, { method: 'POST', headers: { origin }, body: JSON.stringify(body) }),
    env,
    ctx,
  );
const get = async (path: string): Promise<any> =>
  (await worker.fetch(new Request(`https://data.test${path}`), env, ctx)).json();
const feed = async (targets: unknown, more: object = {}): Promise<any> =>
  (await post('/v1/feed', { targets, ...more })).json();
const later = (seconds: number) => vi.useFakeTimers({ now: Date.now() + seconds * 1000, toFake: ['Date'] });

const BILL = { type: 'bill', id: '119-hr-1' };
const MEMBER = { type: 'member', id: 'A000001' };
const COUNCILOR = { type: 'local_official', id: 'ma-boston-p1' };
const draft = {
  id: 'rent-boston',
  title: 'Should Boston cap rents?',
  prompt: 'The council is considering a cap on rent increases.',
  jurisdiction: 'federal',
  target_type: 'bill',
  target_id: '119-hr-1',
  status: 'draft',
};

/** Bills 119-hr-0 to 119-hr-(n - 1). */
const bills = (n: number) => {
  for (let i = 0; i < n; i++) put(db, 'bills', { id: `119-hr-${i}` });
};

function fill() {
  db.raw.exec(`
    insert into members (bioguide_id, name) values ('A000001', 'Ana Ames'), ('B000002', 'Bo Bell');
    insert into bills (id, congress, bill_type, number, title, short_title, status)
      values ('119-hr-1', 119, 'hr', 1, 'To do a thing', 'Thing Act', 'introduced');
    insert into votes (id, chamber, congress, session, roll_number, date, question, result, bill_id) values
      ('house-119-1-1', 'house', 119, 1, 1, '2026-12-02T15:00:00+00:00', 'On Passage', 'Passed', '119-hr-1'),
      ('house-119-1-2', 'house', 119, 1, 2, '2026-12-04T15:00:00+00:00', null, 'Failed', null);
    insert into vote_positions (vote_id, member_id, position) values
      ('house-119-1-1', 'A000001', 'yea'), ('house-119-1-2', 'A000001', 'not_voting'), ('house-119-1-2', 'B000002', 'nay');
    insert into local_officials (id, city, name, current) values ('ma-boston-p1', 'ma-boston', 'Cy Cole', 1);
    insert into local_votes (id, city, meeting_date, question, result, yea_total, nay_total, present_total, absent_total)
      values ('v1', 'ma-boston', '2026-12-03', null, 'Pass', 1, 0, 0, 0);
    insert into local_vote_positions values ('v1', 'ma-boston-p1', 'nay');
    insert into feed_events (id, target_type, target_id, kind, member_type, member_id, occurred_at, summary, payload, dedupe_key) values
      (1, 'bill', '119-hr-1', 'action', null, null, '2026-12-01T12:00:00+00:00', 'H.R. 1: Referred', '{"label":"H.R. 1"}', 'k'),
      (2, 'bill', '119-hr-1', 'cosponsor', 'member', 'A000001', '2026-12-05T12:00:00+00:00', 'New cosponsor', '{}', 'k'),
      (3, 'bill', '119-hr-2', 'cosponsor', 'member', 'A000001', '2026-12-06T12:00:00+00:00', 'New cosponsor', '{}', 'k'),
      (4, 'local_matter', 'ma-boston-9', 'action', null, null, '2026-12-07T12:00:00+00:00', 'Filed', '{}', 'k'),
      (5, 'bill', '119-hr-1', 'discussion_opened', null, null, '2026-12-08T12:00:00+00:00', 'Old', '{}', 'k');
  `);
}

describe('the feed', () => {
  beforeEach(fill);

  it('merges changes, votes and council votes, newest first, each once', async () => {
    const { items, more } = await feed([BILL, MEMBER, COUNCILOR]);
    expect(items.map((e: any) => e.key)).toEqual([
      '3',
      '2',
      'member|A000001|house-119-1-2',
      'local_official|ma-boston-p1|v1',
      'member|A000001|house-119-1-1',
      '1',
    ]);
    expect(more).toBe(false);
    // Followed both ways: shown as the bill's own.
    expect(items[1].reason).toBe('target');
    expect(items[2].summary).toBe('Ana Ames did not vote: roll call');
    expect(items[3]).toMatchObject({ summary: 'Cy Cole voted no: council vote', payload: { local_vote_id: 'v1' } });
    expect(items[4]).toMatchObject({
      summary: 'Ana Ames voted yes: On Passage',
      payload: { vote_id: 'house-119-1-1', position: 'yea', chamber: 'house', bill_title: 'Thing Act' },
    });
    expect(items[5].payload).toEqual({ label: 'H.R. 1' });
  });

  it('filters, pages without overlap and is empty for nobody', async () => {
    const keys = async (more: object) =>
      (await feed([BILL, MEMBER, COUNCILOR], more)).items.map((e: any) => e.key.split('|')[0]);
    expect(await keys({ show: 'bill' })).toEqual(['3', '2', '1']);
    expect(await keys({ show: 'local' })).toEqual([]);
    expect(await keys({ show: 'member' })).toEqual(['3', '2', 'member', 'local_official', 'member']);
    expect(await keys({ show: 'member', level: 'federal' })).toEqual(['3', '2', 'member', 'member']);
    expect(await keys({ show: 'member', level: 'local' })).toEqual(['local_official']);
    const first = await feed([BILL, MEMBER, COUNCILOR], { limit: 4 });
    const second = await feed([BILL, MEMBER, COUNCILOR], { limit: 4, offset: 4 });
    expect([first.more, second.more]).toEqual([true, false]);
    expect(new Set([...first.items, ...second.items].map((e) => e.key)).size).toBe(6);
    expect((await feed([])).items).toEqual([]);
  });

  it('tells followers of a bill when its discussion opens, not before and not for a draft', async () => {
    await saveDiscussion(db, draft, true);
    const opened = async (t: unknown[]) =>
      (await feed(t)).items.filter((e: any) => e.kind === 'discussion_opened').map((e: any) => e.payload.discussion_id);
    expect(await opened([BILL])).toEqual([]);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    await saveDiscussion(db, { ...draft, status: 'open', opens_at: tomorrow }, false);
    expect(await opened([BILL])).toEqual([]);
    later(2 * 86_400);
    expect(await opened([BILL])).toEqual(['rent-boston']);
    expect(await opened([{ type: 'discussion', id: 'rent-boston' }])).toEqual(['rent-boston']);
    expect(await opened([MEMBER])).toEqual([]);
    // Closing it doesn't take the entry back.
    await saveDiscussion(db, { ...draft, status: 'closed' }, false);
    expect(await opened([BILL])).toEqual(['rent-boston']);
  });

  it('refuses odd lists, other sites and huge bodies', async () => {
    const status = async (body: unknown, origin?: string) => (await post('/v1/feed', body, origin)).status;
    expect(await status({})).toBe(400);
    expect(await status([])).toBe(400);
    expect(await status({ targets: [{ type: 'bill' }] })).toBe(400);
    expect(await status({ targets: Array(501).fill(BILL) })).toBe(400);
    expect(await status({ targets: [BILL], show: 'x' })).toBe(400);
    expect(await status({ targets: [BILL], level: 'constructor' })).toBe(400);
    expect(await status({ targets: [BILL] }, 'https://evil.example')).toBe(403);
    expect(await status({ targets: [], pad: 'x'.repeat(70_000) })).toBe(413);
  });
});

describe('discussions', () => {
  it('are readable once published, never as drafts', async () => {
    await saveDiscussion(db, draft, true);
    const all = () => get('/v1/t/published_discussions');
    expect((await all()).rows).toEqual([]);
    expect((await get('/v1/discussion-state?type=bill&id=119-hr-1')).discussion).toBeNull();
    expect((await get('/v1/t/discussions')).error).toBe('not found');
    await saveDiscussion(db, { ...draft, status: 'open' }, false);
    expect((await all()).rows).toMatchObject([{ id: 'rent-boston', status: 'open', residency_required: false }]);
    expect(await get('/v1/discussion-state?type=bill&id=119-hr-1')).toEqual({
      count: 0,
      discussion: { id: 'rent-boston', title: 'Should Boston cap rents?', status: 'open' },
    });
  });
});

describe('asking for a discussion', () => {
  beforeEach(() => bills(MAX_REQUESTS_AN_HOUR + 1));
  const ask = (n: number, on = true, id = '119-hr-1') =>
    post('/v1/discussion-requests', { type: 'bill', id, token: String(n).padStart(22, 'a'), on });
  const asked = async () => (await get('/v1/discussion-state?type=bill&id=119-hr-1')).count;

  it('counts each browser once and can be taken back', async () => {
    await ask(1);
    await ask(1);
    await ask(2);
    expect(await asked()).toBe(2);
    await ask(1, false);
    expect(await asked()).toBe(1);
  });

  it('refuses other sites and odd items, and slows down at a site-wide limit', async () => {
    const body = { type: 'bill', id: '119-hr-1', token: 'a'.repeat(22), on: true };
    expect((await post('/v1/discussion-requests', body, 'https://evil.example')).status).toBe(403);
    expect((await post('/v1/discussion-requests', { ...body, type: 'member' })).status).toBe(400);
    expect((await post('/v1/discussion-requests', { ...body, token: 'short' })).status).toBe(400);
    // Made up, so it would only fill the table and the maintainers' list.
    expect((await post('/v1/discussion-requests', { ...body, id: '119-hr-99999' })).status).toBe(404);
    for (let n = 0; n < MAX_REQUESTS_AN_HOUR; n++) expect((await ask(n, true, `119-hr-${n}`)).status).toBe(200);
    expect((await ask(999)).status).toBe(429);
    later(3700);
    expect((await ask(999)).status).toBe(200);
  });

  it('is limited per client, separately from reads', async () => {
    env.ASK_LIMITER = { limit: async () => ({ success: false }) };
    expect((await ask(1)).status).toBe(429);
    expect((await post('/v1/feed', { targets: [] })).status).toBe(200);
  });

  it('is forgotten after 180 days, and /health notices when that stops', async () => {
    await ask(1);
    expect((await get('/health')).ok).toBe(true);
    later(181 * 86_400);
    expect((await get('/health')).ok).toBe(false);
    await worker.scheduled(null, env);
    expect(await asked()).toBe(0);
    expect((await get('/health')).ok).toBe(true);
  });
});

it('tells the syncs, and only them, what to keep', async () => {
  put(db, 'members', { bioguide_id: 'A000001' });
  put(db, 'local_matters', { id: 'ma-boston-1' });
  bills(2);
  // Something not in the public data isn't listed, or made-up ids could fill the list.
  await addFollowed(db, [MEMBER, BILL, { type: 'bill', id: 'made-up' }]);
  await saveDiscussion(db, { ...draft, target_id: '119-hr-7' }, true);
  await post('/v1/discussion-requests', { type: 'local_matter', id: 'ma-boston-1', token: 'a'.repeat(22), on: true });
  const kept = (token: string) =>
    worker.fetch(
      new Request('https://data.test/v1/ingest/kept', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: '{}',
      }),
      env,
      ctx,
    );
  expect((await kept('nope')).status).toBe(401);
  const { targets } = (await (await kept(TOKEN)).json()) as { targets: { type: string; id: string }[] };
  expect(targets.map((t) => t.id).sort()).toEqual(['119-hr-1', '119-hr-7', 'A000001', 'ma-boston-1']);
  expect((await get('/v1/t/followed_targets')).error).toBe('not found');
  expect((await get('/v1/t/discussion_requests')).error).toBe('not found');
});

it('knows every kind of item the site asks about by the id the site gives it', async () => {
  put(db, 'state_bills', { id: 'ocd-bill/1' });
  put(db, 'executive_orders', { document_number: '2026-1' });
  put(db, 'scotus_cases', { cluster_id: 77 });
  put(db, 'capital_projects', { city: 'ma-boston', proj_id: 'CCC25057' });
  put(db, 'state_executive_orders', { state: 'MA', number: 635, label: '635' });
  put(db, 'state_executive_orders', { state: 'CT', number: 3, label: '26-3' });
  put(db, 'state_court_cases', { cluster_id: 10123456, state: 'MA' });
  const ask = async (type: string, id: string) =>
    (await post('/v1/discussion-requests', { type, id, token: 'a'.repeat(22), on: true })).status;
  for (const [type, id] of [
    ['state_bill', 'ocd-bill/1'],
    ['executive_order', '2026-1'],
    ['scotus_case', '77'],
    ['capital_project', 'ma-boston-CCC25057'],
    ['state_order', 'ma-635'],
    ['state_order', 'ct-26-3'],
    ['state_court_case', 'ma-10123456'],
  ])
    expect(await ask(type!, id!), id).toBe(200);
  expect(await ask('state_court_case', 'ct-10123456')).toBe(404);
});

it('keeps a follow made while the hourly list was being read', async () => {
  bills(3);
  const left = () => db.raw.prepare('select target_id as id from followed_targets order by 1').all();
  await addFollowed(db, [{ type: 'bill', id: '119-hr-0' }]);
  later(3600);
  const since = Date.now();
  await addFollowed(db, [{ type: 'bill', id: '119-hr-1' }]);
  await addFollowed(db, [{ type: 'bill', id: '119-hr-2' }]);
  await dropUnfollowed(db, since);
  expect(left()).toEqual([{ id: '119-hr-1' }, { id: '119-hr-2' }]);
});
