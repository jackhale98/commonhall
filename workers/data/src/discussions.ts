import type { D1Database } from './d1.ts';
import { FIRST_OWN_EVENT } from './jobs.ts';
import { QueryError } from './public-read.ts';

/** Discussions as maintainers write them. The checks are the ones Supabase's table made. */
export interface Discussion {
  id: string;
  title: string;
  prompt: string;
  jurisdiction: string;
  district: number | null;
  target_type: string | null;
  target_id: string | null;
  status: 'draft' | 'open' | 'closed';
  residency_required: boolean;
  opens_at: string | null;
  closes_at: string | null;
}

export type Saved = { ok: true } | { ok: false; message: string };

export const TARGET_TYPES = [
  'bill',
  'state_bill',
  'local_matter',
  'executive_order',
  'scotus_case',
  'capital_project',
  'state_order',
  'state_court_case',
];
const STATUSES = ['draft', 'open', 'closed'];
const COLUMNS =
  'id, title, prompt, jurisdiction, district, target_type, target_id, status, residency_required, opens_at, closes_at, created_at';

/** What the caller sent as a discussion, or what is wrong with it. */
export function checkDiscussion(input: unknown): Discussion | string {
  const d = (input ?? {}) as Record<string, unknown>;
  const text = (v: unknown, min: number, max: number): v is string =>
    typeof v === 'string' && v.length >= min && v.length <= max;
  const none = (v: unknown) => v === null || v === undefined || v === '';
  if (!text(d.id, 3, 60) || !/^[a-z0-9][a-z0-9-]*$/.test(d.id))
    return 'The id must be 3 to 60 lowercase letters, numbers and hyphens.';
  if (!text(d.title, 3, 200)) return 'The title must be 3 to 200 characters.';
  if (!text(d.prompt, 10, 2000)) return 'The prompt must be 10 to 2,000 characters.';
  if (!text(d.jurisdiction, 2, 60) || !/^(federal|[a-z]{2}|[a-z]{2}-[a-z-]+)$/.test(d.jurisdiction))
    return 'Choose a jurisdiction.';
  const city = /^[a-z]{2}-/.test(d.jurisdiction);
  const district = none(d.district) ? null : d.district;
  if (district !== null && (!city || !Number.isInteger(district) || Number(district) < 1 || Number(district) > 99))
    return 'Only a city’s discussion can have a council district.';
  if (none(d.target_type) !== none(d.target_id)) return 'Give both what it is about and that item’s id.';
  if (!none(d.target_type) && !TARGET_TYPES.includes(String(d.target_type))) return 'Choose what it is about.';
  if (!none(d.target_id) && !text(d.target_id, 1, 200)) return 'That item id is too long.';
  if (!STATUSES.includes(String(d.status))) return 'Choose a status.';
  const dates: (string | null)[] = [];
  for (const v of [d.opens_at, d.closes_at]) {
    if (none(v)) dates.push(null);
    else if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) dates.push(new Date(v).toISOString());
    else return 'That date can’t be read.';
  }
  const [opens, closes] = dates as [string | null, string | null];
  if (opens && closes && closes <= opens) return 'It has to close after it opens.';
  return {
    id: d.id,
    title: d.title,
    prompt: d.prompt,
    jurisdiction: d.jurisdiction,
    district: district as number | null,
    target_type: none(d.target_type) ? null : String(d.target_type),
    target_id: none(d.target_id) ? null : String(d.target_id),
    status: d.status as Discussion['status'],
    residency_required: d.residency_required === true,
    opens_at: opens,
    closes_at: closes,
  };
}

/** Add a discussion (`create`), or change one. */
export async function saveDiscussion(db: D1Database, input: unknown, create: boolean): Promise<Saved> {
  const d = checkDiscussion(input);
  if (typeof d === 'string') return { ok: false, message: d };
  const at = new Date().toISOString();
  const values = [
    d.title,
    d.prompt,
    d.jurisdiction,
    d.district,
    d.target_type,
    d.target_id,
    d.status,
    d.residency_required ? 1 : 0,
    d.opens_at,
    d.closes_at,
    at,
    d.id,
  ];
  const { meta } = create
    ? await db
        .prepare(
          `insert into discussions (title, prompt, jurisdiction, district, target_type, target_id, status,
                                    residency_required, opens_at, closes_at, updated_at, id, created_at, opened_at)
           values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?11, iif(?7 = 'open', ?11, null)) on conflict (id) do nothing`,
        )
        .bind(...values)
        .run()
    : await db
        .prepare(
          `update discussions set title = ?1, prompt = ?2, jurisdiction = ?3, district = ?4, target_type = ?5,
                  target_id = ?6, status = ?7, residency_required = ?8, opens_at = ?9, closes_at = ?10, updated_at = ?11,
                  opened_at = coalesce(opened_at, iif(?7 = 'open', ?11, null))
            where id = ?12`,
        )
        .bind(...values)
        .run();
  if (meta?.changes) return { ok: true };
  return {
    ok: false,
    message: create ? 'A discussion with that id already exists.' : 'That discussion doesn’t exist.',
  };
}

/** Take a discussion down for good. False if there was none. A finished one is closed instead. */
export async function removeDiscussion(db: D1Database, id: string): Promise<boolean> {
  const { meta } = await db.prepare('delete from discussions where id = ?').bind(id).run();
  return Boolean(meta?.changes);
}

/** Every discussion, drafts too, newest first: for the maintainers' page only. */
export async function allDiscussions(db: D1Database): Promise<(Discussion & { created_at: string })[]> {
  const { results } = await db
    .prepare(`select ${COLUMNS} from discussions order by created_at desc, id limit 1000`)
    .all<Omit<Discussion, 'residency_required'> & { residency_required: number; created_at: string }>();
  return results.map((r) => ({ ...r, residency_required: r.residency_required === 1 }));
}

/** Days a request for a discussion is kept, as in Supabase. */
const KEEP_DAYS = 180;
/** How long the feed goes back, as in Supabase. */
const FEED_DAYS = 180;
/** New requests an hour, everyone together: a brake beside the limit per client. */
export const MAX_REQUESTS_AN_HOUR = 300;
/** And a day, which bounds the table: 180 days of them are about 40 MB. */
export const MAX_REQUESTS_A_DAY = 1000;
const ID = /^[\w.:/-]{1,200}$/;
const now = () => Math.floor(Date.now() / 1000);

export interface Item {
  type: string;
  id: string;
}

/** SQL for whether the public data has an item. `type` and `id` are SQL too, never values. */
const isHeld = (type: string, id: string) => `case ${type}
    when 'bill' then exists (select 1 from bills where id = ${id})
    when 'member' then exists (select 1 from members where bioguide_id = ${id})
    when 'state_bill' then exists (select 1 from state_bills where id = ${id})
    when 'state_legislator' then exists (select 1 from state_legislators where id = ${id})
    when 'local_matter' then exists (select 1 from local_matters where id = ${id})
    when 'local_official' then exists (select 1 from local_officials where id = ${id})
    when 'executive_order' then exists (select 1 from executive_orders where document_number = ${id})
    when 'scotus_case' then exists (select 1 from scotus_cases where cluster_id = cast(${id} as integer))
    when 'capital_project' then exists (select 1 from capital_projects where city || '-' || proj_id = ${id})
    when 'state_order' then exists (
      select 1 from state_executive_orders where lower(state || '-' || label) = ${id})
    when 'state_court_case' then exists (
      select 1 from state_court_cases where cluster_id = cast(substr(${id}, 4) as integer) and lower(state) = substr(${id}, 1, 2))
    else 0 end`;

export function item(type: unknown, id: unknown): Item {
  if (typeof type !== 'string' || !TARGET_TYPES.includes(type) || typeof id !== 'string' || !ID.test(id))
    throw new QueryError('type and id: something a discussion can be about');
  return { type, id };
}

/** An item's newest published discussion, and how many people asked for one. */
export async function discussionState(db: D1Database, { type, id }: Item) {
  const [asked, found] = await db.batch([
    db.prepare('select count(*) as n from discussion_requests where target_type = ? and target_id = ?').bind(type, id),
    db
      .prepare(
        `select id, title, status from published_discussions where target_type = ? and target_id = ?
          order by status = 'open' desc, created_at desc limit 1`,
      )
      .bind(type, id),
  ]);
  return { count: (asked!.results[0] as { n: number }).n, discussion: found!.results[0] ?? null };
}

/** Ask for a discussion of an item, or take that back. The token names the browser for this item only. */
export async function request(db: D1Database, body: Record<string, unknown>): Promise<'ok' | 'busy' | 'unknown'> {
  const { type, id } = item(body.type, body.id);
  const token = body.token;
  if (typeof token !== 'string' || !/^[\w-]{22}$/.test(token)) throw new QueryError('token: 22 random characters');
  if (body.on !== true) {
    await db
      .prepare('delete from discussion_requests where target_type = ? and target_id = ? and token = ?')
      .bind(type, id, token)
      .run();
    return 'ok';
  }
  const held = await db
    .prepare(`select ${isHeld('?1', '?2')} as held`)
    .bind(type, id)
    .first<{ held: number }>();
  if (!held?.held) return 'unknown';
  // The brakes are part of the statement, so requests at once can't pass them.
  const { meta } = await db
    .prepare(
      `insert into discussion_requests (target_type, target_id, token, asked_at)
       select ?1, ?2, ?3, ?4 where (select count(*) from discussion_requests where asked_at > ?4 - 3600) < ?5
          and (select count(*) from discussion_requests where asked_at > ?4 - 86400) < ?6
       on conflict do update set asked_at = asked_at`,
    )
    .bind(type, id, token, now(), MAX_REQUESTS_AN_HOUR, MAX_REQUESTS_A_DAY)
    .run();
  return meta?.changes ? 'ok' : 'busy';
}

/** What people asked to discuss, most asked first: for the maintainers' page. */
export async function requested(db: D1Database) {
  const { results } = await db
    .prepare(
      `select target_type, target_id, count(*) as requests, max(asked_at) as latest from discussion_requests
        group by 1, 2 order by 3 desc, 4 desc limit 200`,
    )
    .all<{ target_type: string; target_id: string; requests: number; latest: number }>();
  return results;
}

/** Take an item off that list: the requests up to the newest the maintainer saw. */
export async function clearRequests(db: D1Database, type: unknown, id: unknown, until: unknown): Promise<number> {
  const target = item(type, id);
  const { meta } = await db
    .prepare('delete from discussion_requests where target_type = ? and target_id = ? and asked_at <= ?')
    .bind(target.type, target.id, Number(until) || 0)
    .run();
  return meta?.changes ?? 0;
}

/**
 * Note things that someone follows. Only what is here is kept, so made-up ids can't grow the
 * list past the public data. Something not copied here yet is noted within the hour.
 */
export async function addFollowed(db: D1Database, list: Item[]): Promise<void> {
  await db
    .prepare(
      `insert into followed_targets (target_type, target_id, named_at)
       select distinct j.value ->> 0, j.value ->> 1, ?2 from json_each(?1) j
        where ${isHeld('j.value ->> 0', 'j.value ->> 1')}
       on conflict do update set named_at = excluded.named_at`,
    )
    .bind(JSON.stringify(list.map((t) => [t.type, t.id])), Date.now())
    .run();
}

/**
 * Once everything followed has been named again: drop what wasn't since `since` (milliseconds).
 * The minute's grace covers a follow made while the list was being read, and clocks that differ.
 */
export async function dropUnfollowed(db: D1Database, since: number): Promise<void> {
  await db
    .prepare('delete from followed_targets where named_at < ?')
    .bind(since - 60_000)
    .run();
}

/** What someone follows, that has a discussion, or that someone asked to discuss. */
export const KEPT = `select target_type as type, target_id as id from followed_targets
  union select target_type, target_id from discussions where target_id is not null
  union select target_type, target_id from discussion_requests`;

/** Everything a sync must not delete: followed, discussed (drafts too) or asked about. */
export async function keptTargets(db: D1Database): Promise<Item[]> {
  const { results } = await db.prepare(KEPT).all<Item>();
  return results;
}

/** Hourly: drop old requests and feed events, and say it was done (see /health). */
export async function cleanUp(db: D1Database): Promise<void> {
  const at = now();
  await db.batch([
    db.prepare('delete from discussion_requests where asked_at <= ?').bind(at - KEEP_DAYS * 86_400),
    // Supabase deletes its own, and its copy follows; those made here are kept as long.
    db
      .prepare(`delete from feed_events where id >= ${FIRST_OWN_EVENT} and occurred_at < ?`)
      .bind(new Date((at - FEED_DAYS * 86_400) * 1000).toISOString()),
    db
      .prepare(
        `insert into upkeep (job, finished_at) values ('clean-up', ?)
         on conflict (job) do update set finished_at = excluded.finished_at`,
      )
      .bind(at),
  ]);
}

/** Whether the clean-up still runs. */
export async function cleanUpRuns(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare("select finished_at from upkeep where job = 'clean-up'")
    .first<{ finished_at: number }>();
  return !!row && now() - row.finished_at < 3 * 3600;
}
