/**
 * The feed (docs/decisions.md §150): what happened to the things someone follows. The site
 * sends the list with each question and nothing is kept, so this Worker never learns whose it
 * is. Changes come from feed_events; votes and new discussions from their own tables.
 */
import type { D1Database } from './d1.ts';
import type { Item } from './discussions.ts';
import { QueryError } from './public-read.ts';

const PEOPLE = { federal: 'member', state: 'state_legislator', local: 'local_official' } as const;
const SHOWS = { bill: 'bill', state: 'state_bill', local: 'local_matter' } as const;
const MAX_TARGETS = 500;
/** How far back the pages go. */
const MAX_DEPTH = 600;
const MAX_PAGE = 50;

interface Entry {
  key: string;
  target_type: string;
  target_id: string;
  kind: string;
  member_type: string | null;
  member_id: string | null;
  occurred_at: string;
  summary: string;
  payload: Record<string, unknown>;
  reason: 'target' | 'legislator';
}

interface Vote {
  id: string;
  who: string;
  name: string;
  position: string;
  at: string;
  question: string | null;
  result: string | null;
  [more: string]: unknown;
}

const SAID: Record<string, string> = { yea: 'yes', nay: 'no', present: 'present' };

function targets(value: unknown): Item[] {
  const ok =
    Array.isArray(value) &&
    value.length <= MAX_TARGETS &&
    value.every(
      (t: Partial<Item> | null) =>
        typeof t?.type === 'string' && typeof t.id === 'string' && /^\w{1,40}$/.test(t.type) && t.id.length <= 200,
    );
  if (!ok) throw new QueryError(`targets: up to ${MAX_TARGETS}, each with a type and an id`);
  return value as Item[];
}

const whole = (value: unknown, fallback: number, max: number): number =>
  Number.isInteger(value) && (value as number) >= 0 ? Math.min(value as number, max) : fallback;

function voteEntry(
  v: Vote,
  type: 'member' | 'local_official',
  payload: Record<string, unknown>,
  unnamed: string,
): Entry {
  const said = SAID[v.position];
  return {
    key: `${type}|${v.who}|${v.id}`,
    target_type: type,
    target_id: v.who,
    kind: 'vote',
    member_type: type,
    member_id: v.who,
    occurred_at: v.at,
    summary: `${v.name} ${said ? `voted ${said}` : 'did not vote'}: ${v.question ?? unnamed}`,
    payload: { position: v.position, result: v.result, question: v.question, ...payload },
    reason: 'legislator',
  };
}

/**
 * One page, newest first. `show` is the filter on the page: '' for everything, or "bill",
 * "state", "local", or "member" (people), which `level` narrows to one level of government.
 */
export async function feed(db: D1Database, body: Record<string, unknown>): Promise<{ items: Entry[]; more: boolean }> {
  const mine = JSON.stringify(targets(body.targets).map((t) => [t.type, t.id]));
  const show = String(body.show ?? '');
  const level = String(body.level ?? '');
  const subject = Object.hasOwn(SHOWS, show) ? SHOWS[show as keyof typeof SHOWS] : null;
  if (show && show !== 'member' && !subject) throw new QueryError('show: bill, member, state or local');
  if (level && !Object.hasOwn(PEOPLE, level)) throw new QueryError('level: federal, state or local');
  const people: string[] = show === 'member' && level ? [PEOPLE[level as keyof typeof PEOPLE]] : Object.values(PEOPLE);
  const limit = whole(body.limit, 30, MAX_PAGE) || 1;
  const offset = whole(body.offset, 0, MAX_DEPTH);
  // Each source gives enough for this page and one more, and the newest of them all win.
  const enough = offset + limit + 1;

  const followed = 'mine as materialized (select value ->> 0 as type, value ->> 1 as id from json_each(?1))';
  // What an entry may be about; null for anything. "Legislators" shows people's own entries and
  // what they did on anything.
  const about = subject ? [subject] : show === 'member' ? people : null;
  const event = (reason: string, join: string, column: string) =>
    db
      .prepare(
        `with ${followed}
         select e.id, e.target_type, e.target_id, e.kind, e.member_type, e.member_id, e.occurred_at, e.summary,
                e.payload, '${reason}' as reason from mine m join feed_events e on ${join}
          where e.kind <> 'discussion_opened' and (?2 is null or ${column} in (select value from json_each(?2)))
          order by e.occurred_at desc, e.id desc limit ${enough}`,
      )
      .bind(mine, about && JSON.stringify(about));
  const [byTarget, byPerson, roll, council, opened] = await db.batch([
    event('target', 'e.target_type = m.type and e.target_id = m.id', 'e.target_type'),
    event(
      'legislator',
      'e.member_type = m.type and e.member_id = m.id',
      show === 'member' ? 'e.member_type' : 'e.target_type',
    ),
    db
      .prepare(
        `with ${followed}
         select v.id, p.member_id as who, mem.name, p.position, v.date as at, v.question, v.title, v.result, v.chamber,
                v.bill_id, coalesce(b.short_title, b.title) as bill_title
           from votes v
           cross join mine m
           cross join vote_positions p on p.vote_id = v.id and p.member_id = m.id
           join members mem on mem.bioguide_id = p.member_id
           left join bills b on b.id = v.bill_id
          where m.type = 'member' and v.date is not null
          order by v.date desc, v.id desc limit ${subject || !people.includes('member') ? 0 : enough}`,
      )
      .bind(mine),
    db
      .prepare(
        `with ${followed}
         select v.id, p.official_id as who, o.name, p.position, v.meeting_date || 'T00:00:00+00:00' as at, v.question,
                v.result, v.matter_id
           from local_votes v
           cross join mine m
           cross join local_vote_positions p on p.vote_id = v.id and p.official_id = m.id
           join local_officials o on o.id = p.official_id
          where m.type = 'local_official' and v.meeting_date is not null
          order by v.meeting_date desc, v.id desc limit ${subject || !people.includes('local_official') ? 0 : enough}`,
      )
      .bind(mine),
    db
      .prepare(
        `with ${followed}, news as (
           select d.*, max(d.opened_at, coalesce(d.opens_at, d.opened_at)) as at from discussions d
            where d.status <> 'draft' and d.opened_at is not null)
         select d.id, d.title, d.jurisdiction, d.at, coalesce(d.target_type, 'discussion') as target_type,
                coalesce(d.target_id, d.id) as target_id
           from news d
          where d.at <= ?2 and (?3 is null or d.target_type in (select value from json_each(?3)))
            and ((d.target_type, d.target_id) in (select type, id from mine)
                 or ('discussion', d.id) in (select type, id from mine))
          order by d.at desc limit ${enough}`,
      )
      .bind(mine, new Date().toISOString(), about && JSON.stringify(about)),
  ]);

  const entries = new Map<string, Entry>();
  const add = (e: Entry) => {
    // Followed for two reasons: said once, as the thing itself.
    if (!entries.has(e.key)) entries.set(e.key, e);
  };
  for (const { id, payload, ...e } of [...byTarget!.results, ...byPerson!.results] as (Omit<
    Entry,
    'key' | 'payload'
  > & {
    id: number;
    payload: string;
  })[])
    add({ ...e, key: String(id), payload: JSON.parse(payload) as Record<string, unknown> });
  for (const v of roll!.results as Vote[])
    add(
      voteEntry(
        v,
        'member',
        { vote_id: v.id, bill_id: v.bill_id, chamber: v.chamber, title: v.title, bill_title: v.bill_title },
        'roll call',
      ),
    );
  for (const v of council!.results as Vote[])
    add(voteEntry(v, 'local_official', { local_vote_id: v.id, matter_id: v.matter_id }, 'council vote'));
  for (const d of opened!.results as {
    id: string;
    title: string;
    jurisdiction: string;
    at: string;
    target_type: string;
    target_id: string;
  }[])
    add({
      key: `discussion|${d.id}`,
      target_type: d.target_type,
      target_id: d.target_id,
      kind: 'discussion_opened',
      member_type: null,
      member_id: null,
      occurred_at: d.at,
      summary: `New discussion: ${d.title}`,
      payload: { discussion_id: d.id, title: d.title, jurisdiction: d.jurisdiction },
      reason: 'target',
    });
  // Entries of one moment stay in the order they came, so pages never overlap.
  const sorted = [...entries.values()].sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at));
  return {
    items: sorted.slice(offset, offset + limit),
    more: sorted.length > offset + limit && offset + limit <= MAX_DEPTH,
  };
}
