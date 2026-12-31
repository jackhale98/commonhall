/**
 * Public reads of Congress: bills, roll calls and members' votes (docs/decisions.md §148).
 * Rows have the names and shapes PostgREST gave the site, so pages changed little.
 */
import type { D1Database, D1PreparedStatement } from './d1.ts';

type Row = Record<string, unknown>;

const BILL_LIST = [
  'id',
  'congress',
  'bill_type',
  'number',
  'title',
  'short_title',
  'introduced_date',
  'latest_action_date',
  'latest_action_text',
  'status',
  'sponsor_id',
  'policy_area',
  'law_number',
];
const LIST = BILL_LIST.join(', ');
const DETAIL = [
  ...BILL_LIST,
  'origin_chamber',
  'summary_text',
  'text_url',
  'congress_gov_url',
  'update_date',
  'cosponsors_count',
  'constitution_refs',
  'subjects',
  'committees',
  'cosponsors',
  'actions',
].join(', ');
const VOTE = `id, chamber, congress, session, roll_number, date, question, title, vote_type, majority_requirement, result,
  bill_id, amendment, yea_total, nay_total, present_total, not_voting_total, source_url, nomination_id`;
const MEMBER_REF = 'bioguide_id, name, party, state, district, chamber';

const HOUSE = ['hr', 'hjres', 'hconres', 'hres'];
const SENATE = ['s', 'sjres', 'sconres', 'sres'];
const marks = (list: unknown[]) => list.map(() => '?').join(', ');

/** Parse the JSON columns of a bill row. */
function whole(row: Row): Row {
  const out = { ...row };
  for (const k of ['subjects', 'committees', 'cosponsors', 'actions', 'constitution_refs'])
    if (typeof out[k] === 'string') out[k] = JSON.parse(out[k] as string);
  return out;
}

export interface BillFilters {
  congress?: number;
  chamber?: 'house' | 'senate';
  status?: string[];
  policy?: string;
  sponsor?: string;
  party?: string;
  ids?: string[];
  sort?: 'latest' | 'introduced';
  limit: number;
  offset: number;
}

function conditions(f: BillFilters): { where: string; binds: unknown[] } {
  const parts: string[] = [];
  const binds: unknown[] = [];
  const add = (sql: string, ...values: unknown[]) => {
    parts.push(sql);
    binds.push(...values);
  };
  if (f.congress !== undefined) add('b.congress = ?', f.congress);
  if (f.chamber) {
    const types = f.chamber === 'house' ? HOUSE : SENATE;
    add(`b.bill_type in (${marks(types)})`, ...types);
  }
  if (f.status?.length) add(`b.status in (${marks(f.status)})`, ...f.status);
  if (f.policy) add('b.policy_area = ?', f.policy);
  if (f.sponsor) add('b.sponsor_id = ?', f.sponsor);
  if (f.party) add('b.sponsor_id in (select bioguide_id from members where party = ?)', f.party);
  // One bound list: D1 allows 100 bound values.
  if (f.ids) add('b.id in (select value from json_each(?))', JSON.stringify(f.ids));
  return { where: parts.join(' and ') || 'true', binds };
}

const LATEST = 'b.latest_action_date desc nulls last, b.id';

export async function listBills(db: D1Database, f: BillFilters): Promise<{ rows: Row[]; total: number }> {
  const { where, binds } = conditions(f);
  const order = f.sort === 'introduced' ? 'b.introduced_date desc nulls last, b.number desc, b.id' : LATEST;
  const [page, totals] = await db.batch([
    db
      .prepare(`select ${LIST} from bills b where ${where} order by ${order} limit ? offset ?`)
      .bind(...binds, f.limit, f.offset),
    db.prepare(`select count(*) as n from bills b where ${where}`).bind(...binds),
  ]);
  return { rows: page!.results as Row[], total: Number((totals!.results[0] as { n: number }).n) };
}

/** Bills found by a search are ranked, so only this many are looked at. */
export const SEARCH_CAP = 200;

const words = (q: string) =>
  q
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, 12);

/** The three-letter pieces of a word, as the trigram index cuts them. */
const pieces = (word: string) => Array.from({ length: Math.max(0, word.length - 2) }, (_, i) => word.slice(i, i + 3));

/** How much of a word's spelling appears in the closest word of a title, from 0 to 1. */
export function likeness(word: string, title: string[]): number {
  const pairs = (w: string) => {
    const s = ` ${w} `;
    return Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2));
  };
  const mine = pairs(word);
  let best = 0;
  for (const t of title) {
    const theirs = pairs(t);
    const left = [...theirs];
    let shared = 0;
    for (const p of mine) {
      const i = left.indexOf(p);
      if (i >= 0) {
        left.splice(i, 1);
        shared++;
      }
    }
    best = Math.max(best, (2 * shared) / (mine.length + theirs.length));
  }
  return best;
}

/**
 * Search, as search_bills did in Postgres: a bill number is a lookup; otherwise titles that
 * begin with the words come first, then words in titles, then in summaries. If nothing
 * matches, titles whose words are spelled like the query's. The filters apply before the cap.
 */
export async function searchBills(
  db: D1Database,
  q: string,
  f: BillFilters,
): Promise<{ rows: Row[]; total: number; capped: boolean }> {
  const page = (rows: Row[]) => ({
    rows: rows.slice(f.offset, f.offset + f.limit),
    total: rows.length,
    capped: rows.length >= SEARCH_CAP,
  });
  const { where, binds } = conditions(f);
  const compact = q.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const number = /^(hr|s|hres|sres|hjres|sjres|hconres|sconres)(\d{1,6})$/.exec(compact);
  if (number) {
    const { results } = await db
      .prepare(
        `select ${LIST} from bills b where b.bill_type = ? and b.number = ? and ${where} order by b.congress desc limit 20`,
      )
      .bind(number[1], Number(number[2]), ...binds)
      .all<Row>();
    return page(results);
  }
  const terms = words(q);
  if (terms.length === 0) return { rows: [], total: 0, capped: false };

  const clean = terms.join(' ');
  const quoted = terms.map((w) => `"${w}"`);
  // Every word begins a word of the title, or every word is somewhere in the title or summary.
  const match = `({short_title title} : (${quoted.map((w) => `${w}*`).join(' AND ')})) OR (${quoted.join(' AND ')})`;
  const { results } = await db
    .prepare(
      `select ${LIST} from (
         select b.*, bm25(bills_fts, 10.0, 8.0, 1.0) as score from bills_fts
           join bills b on b.seq = bills_fts.rowid
          where bills_fts match ? and ${where}) b
        order by (lower(coalesce(b.short_title, '')) = ?) desc,
                 (substr(lower(coalesce(b.short_title, '')), 1, ?) = ?) desc,
                 b.score, ${LATEST}
        limit ${SEARCH_CAP}`,
    )
    .bind(match, ...binds, clean, clean.length, clean)
    .all<Row>();
  if (results.length > 0 || clean.length < 4 || terms.length > 6) return page(results);

  // Probably a typo: the titles sharing the most three-letter pieces, then each word compared.
  const long = terms.filter((w) => w.length >= 3);
  const parts = [...new Set(long.flatMap(pieces))].slice(0, 40);
  if (parts.length === 0) return page([]);
  const { results: near } = await db
    .prepare(
      // One joined search: D1 allows only a few terms in a compound select.
      `with best as (select bills_pieces.rowid as seq, count(*) as n
                      from json_each(?) piece cross join bills_pieces
                     where bills_pieces match piece.value group by bills_pieces.rowid)
       select ${LIST} from best join bills b using (seq) where ${where} order by best.n desc, ${LATEST} limit 300`,
    )
    .bind(JSON.stringify(parts.map((p) => `"${p}"`)), ...binds)
    .all<Row>();
  const scored = near
    .map((row) => {
      const title = titleWords(`${row.short_title ?? ''} ${row.title}`);
      const each = long.map((w) => likeness(w, title));
      // A short title is what people search for: count it twice.
      const short = titleWords(String(row.short_title ?? ''));
      const sum = each.reduce((a, b) => a + b, 0) + long.reduce((n, w) => n + likeness(w, short), 0);
      return { row, worst: Math.min(...each), sum };
    })
    .filter((s) => s.worst >= 0.6)
    .sort((a, b) => b.sum - a.sum);
  return page(scored.slice(0, SEARCH_CAP).map((s) => s.row));
}

/** A title's words; long titles are cut, since only close spellings matter. */
const titleWords = (text: string) =>
  [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean),
    ),
  ].slice(0, 200);

/** One bill with everything its page shows. */
export async function billPage(db: D1Database, id: string): Promise<Row | null> {
  const [bill, sponsor, cosponsors, votes] = await db.batch([
    db.prepare(`select ${DETAIL} from bills where id = ?`).bind(id),
    db
      .prepare(`select ${MEMBER_REF} from members where bioguide_id = (select sponsor_id from bills where id = ?)`)
      .bind(id),
    db
      .prepare(
        `select ${MEMBER_REF} from members where bioguide_id in
           (select c.value ->> 'member_id' from bills b, json_each(b.cosponsors) c where b.id = ?)`,
      )
      .bind(id),
    db.prepare(`select ${VOTE} from votes where bill_id = ? order by date desc nulls last, id desc`).bind(id),
  ]);
  const row = bill!.results[0] as Row | undefined;
  if (!row) return null;
  const { actions, cosponsors: list, subjects, committees, ...rest } = whole(row);
  const members = new Map((cosponsors!.results as Row[]).map((m) => [m.bioguide_id, m]));
  return {
    bill: rest,
    sponsor: sponsor!.results[0] ?? null,
    actions,
    cosponsors: (list as Row[]).map((c) => ({ ...c, member: members.get(c.member_id) ?? null })),
    subjects,
    committees,
    votes: votes!.results,
  };
}

/** One roll call with every member's position and the title of the bill it was on. */
export async function votePage(db: D1Database, id: string): Promise<Row | null> {
  const [vote, bill, positions] = await db.batch([
    db.prepare(`select ${VOTE} from votes where id = ?`).bind(id),
    db.prepare('select id, short_title, title from bills where id = (select bill_id from votes where id = ?)').bind(id),
    db
      .prepare(
        `select p.member_id, p.position, p.party, m.name, m.party as member_party, m.state, m.district, m.chamber
           from vote_positions p left join members m on m.bioguide_id = p.member_id
          where p.vote_id = ? order by p.member_id`,
      )
      .bind(id),
  ]);
  if (!vote!.results[0]) return null;
  return {
    vote: vote!.results[0],
    bill: bill!.results[0] ?? null,
    positions: (positions!.results as Row[]).map((p) => ({
      member_id: p.member_id,
      position: p.position,
      party: p.party,
      member:
        p.name === null
          ? null
          : {
              bioguide_id: p.member_id,
              name: p.name,
              party: p.member_party,
              state: p.state,
              district: p.district,
              chamber: p.chamber,
            },
    })),
  };
}

/** How the given members voted, newest roll call first (Postgres's member_votes). */
export async function memberVotes(db: D1Database, ids: string[], limit: number, offset: number): Promise<Row[]> {
  const { results } = await db
    .prepare(
      `select p.member_id, p.vote_id, p.position, v.chamber, v.congress, v.roll_number, v.date, v.question, v.title,
              v.bill_id, coalesce(b.short_title, b.title) as bill_title, v.result, v.yea_total, v.nay_total
         from vote_positions p join votes v on v.id = p.vote_id left join bills b on b.id = v.bill_id
        where p.member_id in (${marks(ids)})
        order by v.date desc nulls last, p.vote_id desc, p.member_id limit ? offset ?`,
    )
    .bind(...ids, limit, offset)
    .all<Row>();
  return results;
}

/** The given members' positions on every roll call on a bill. */
export async function positionsOnBill(db: D1Database, bill: string, ids: string[]): Promise<Row[]> {
  const { results } = await db
    .prepare(
      `select p.vote_id, p.member_id, p.position from votes v
         join vote_positions p on p.vote_id = v.id and p.member_id in (${marks(ids)}) where v.bill_id = ?`,
    )
    .bind(...ids, bill)
    .all<Row>();
  return results;
}

/** Roll calls of a Congress, newest first. */
export async function listVotes(db: D1Database, congress: number): Promise<Row[]> {
  const { results } = await db
    .prepare(`select ${VOTE} from votes where congress = ? order by date desc nulls last, id desc`)
    .bind(congress)
    .all<Row>();
  return results;
}

// ---- For the nightly build ---------------------------------------------------

/** Every bill of a Congress, list columns, in pages by id. */
export async function allBills(db: D1Database, congress: number, after: string, limit: number): Promise<Row[]> {
  const { results } = await db
    .prepare(`select ${LIST} from bills where congress = ? and id > ? order by id limit ?`)
    .bind(congress, after, limit)
    .all<Row>();
  return results;
}

/** Whole bills: the ones that moved, in pages by id, or the ones asked for. */
export async function wholeBills(
  db: D1Database,
  what: { congress: number; after: string; limit: number } | { ids: string[] },
): Promise<Row[]> {
  const statement: D1PreparedStatement =
    'ids' in what
      ? db.prepare(`select ${DETAIL} from bills where id in (${marks(what.ids)}) order by id`).bind(...what.ids)
      : db
          .prepare(`select ${DETAIL} from bills where congress = ? and moving = 1 and id > ? order by id limit ?`)
          .bind(what.congress, what.after, what.limit);
  return (await statement.all<Row>()).results.map(whole);
}

/** Every bill's committees in a Congress, in pages by bill id. */
export async function referrals(db: D1Database, congress: number, after: string, limit: number): Promise<Row[]> {
  const { results } = await db
    .prepare(
      "select id, committees from bills where congress = ? and id > ? and committees <> '[]' order by id limit ?",
    )
    .bind(congress, after, limit)
    .all<Row>();
  return results.map(whole);
}

/** Members' voting and cosponsoring totals for a Congress (Postgres's member_* views). */
export async function memberStats(db: D1Database, congress: number): Promise<Row> {
  // A party's majority on a roll call; a tie counts for neither side.
  const majorities = `majorities as (
    select p.vote_id, p.party,
           case when sum(p.position = 'yea') > sum(p.position = 'nay') then 'yea'
                when sum(p.position = 'nay') > sum(p.position = 'yea') then 'nay' end as majority
      from votes v join vote_positions p on p.vote_id = v.id
     where v.congress = ?1 and p.party in ('D', 'R') and p.position in ('yea', 'nay')
     group by p.vote_id, p.party)`;
  const [votes, unity, cosponsored] = await db.batch([
    db
      .prepare(
        `with ${majorities}
         select p.member_id, v.congress, count(*) as total_votes, sum(p.position in ('yea', 'nay')) as votes_cast,
                sum(p.position = 'not_voting') as missed,
                sum(p.position in ('yea', 'nay') and p.position is m.majority) as with_party,
                sum(p.position in ('yea', 'nay') and m.majority is not null) as party_line_votes
           from votes v join vote_positions p on p.vote_id = v.id
           left join majorities m on m.vote_id = p.vote_id and m.party = p.party
          where v.congress = ?1 group by p.member_id order by p.member_id`,
      )
      .bind(congress),
    db
      .prepare(
        `with ${majorities},
         split as (select d.vote_id from majorities d join majorities r on r.vote_id = d.vote_id
                    where d.party = 'D' and r.party = 'R' and d.majority <> r.majority)
         select p.member_id, v.congress, v.chamber, p.party, count(*) as party_votes,
                sum(p.position = m.majority) as with_party
           from split s join votes v on v.id = s.vote_id
           join vote_positions p on p.vote_id = s.vote_id
           join majorities m on m.vote_id = p.vote_id and m.party = p.party
          where p.position in ('yea', 'nay')
          group by p.member_id, v.chamber, p.party order by p.member_id, v.chamber, p.party`,
      )
      .bind(congress),
    db
      .prepare(
        `select c.value ->> 'member_id' as member_id, count(*) as cosponsored
           from bills b, json_each(b.cosponsors) c
          where b.congress = ?1 and c.value ->> 'withdrawn_date' is null
          group by 1 order by 1`,
      )
      .bind(congress),
  ]);
  return { votes: votes!.results, unity: unity!.results, cosponsored: cosponsored!.results };
}

/** What is stored per Congress, which the sync compares with Supabase once a day. */
export async function congressCoverage(db: D1Database): Promise<Row[]> {
  const { results } = await db
    .prepare(
      `select congress, sum(bills) as bills, sum(votes) as votes, sum(positions) as positions, max(newest) as newest_update
         from (select congress, count(*) as bills, 0 as votes, 0 as positions, max(update_date) as newest from bills group by congress
               union all select congress, 0, count(*), 0, null from votes group by congress
               union all select v.congress, 0, 0, count(*), null from votes v join vote_positions p on p.vote_id = v.id group by v.congress)
        group by congress order by congress`,
    )
    .all<Row>();
  return results;
}

// ---- Addresses ----------------------------------------------------------------

/** The parameters each read uses (cacheKey in index.ts). */
export const CONGRESS_PARAMS: Record<string, string[]> = {
  '/v1/bills': ['ids', 'congress', 'chamber', 'status', 'policy', 'sponsor', 'party', 'sort', 'q', 'limit', 'offset'],
  '/v1/bill': ['id'],
  '/v1/bill-positions': ['id', 'members'],
  '/v1/vote': ['id'],
  '/v1/votes': ['congress'],
  '/v1/member-votes': ['members', 'limit', 'offset'],
  '/v1/congress/bills': ['congress', 'after'],
  '/v1/congress/whole-bills': ['congress', 'after', 'ids'],
  '/v1/congress/referrals': ['congress', 'after'],
  '/v1/congress/member-stats': ['congress'],
};

const BILL_ID = /^\d{2,3}-(hr|s|hres|sres|hjres|sjres|hconres|sconres)-\d{1,6}$/;
const VOTE_ID = /^(house|senate)-\d{2,3}-\d-\d{1,5}$/;
const MEMBER_ID = /^[A-Z]\d{6}$/;
const MAX_PAGE = 100;
/** Pages sent to the build: bills in a list, and whole bills (about 10 kB each). */
export const LIST_PAGE = 5000;
export const WHOLE_PAGE = 90;

/** A bad request: the message is the answer. */
class Refused extends Error {}

const list = (url: URL, name: string) =>
  (url.searchParams.get(name) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

function ids(url: URL, name: string, pattern: RegExp, max: number): string[] {
  const out = [...new Set(list(url, name))];
  if (out.length > max || !out.every((id) => pattern.test(id))) throw new Refused(`${name}: up to ${max} valid ids`);
  return out;
}

function one(url: URL, pattern: RegExp): string {
  const id = url.searchParams.get('id') ?? '';
  if (!pattern.test(id)) throw new Refused('id is missing or malformed');
  return id;
}

function count(url: URL, name: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(name);
  const n = raw === null ? fallback : Number(raw);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
}

function congressOf(url: URL): number {
  const n = Number(url.searchParams.get('congress'));
  if (!Number.isInteger(n) || n < 93 || n > 200) throw new Refused('congress is required');
  return n;
}

function pick<T extends string>(url: URL, name: string, allowed: readonly T[]): T | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return undefined;
  if (!allowed.includes(raw as T)) throw new Refused(`${name}: one of ${allowed.join(', ')}`);
  return raw as T;
}

function filters(url: URL): BillFilters {
  const text = (name: string) => (url.searchParams.get(name) ?? '').slice(0, 100) || undefined;
  const status = list(url, 'status');
  if (status.length > 10 || !status.every((s) => /^[a-z_]{1,30}$/.test(s))) throw new Refused('status is malformed');
  const sponsor = text('sponsor');
  if (sponsor && !MEMBER_ID.test(sponsor)) throw new Refused('sponsor must be a Bioguide id');
  return {
    congress: url.searchParams.has('congress') ? congressOf(url) : undefined,
    chamber: pick(url, 'chamber', ['house', 'senate'] as const),
    status,
    policy: text('policy'),
    sponsor,
    party: pick(url, 'party', ['D', 'R', 'I'] as const),
    ids: url.searchParams.has('ids') ? ids(url, 'ids', BILL_ID, 200) : undefined,
    sort: pick(url, 'sort', ['latest', 'introduced'] as const),
    limit: count(url, 'limit', 25, 200),
    offset: count(url, 'offset', 0, 100_000),
  };
}

export interface Answer {
  status: number;
  body: unknown;
  /** How long it may be cached. */
  for: 'page' | 'build';
}

/** Answers the Congress reads. Null for a path that isn't one. */
export async function readCongress(db: D1Database, url: URL): Promise<Answer | null> {
  if (!(url.pathname in CONGRESS_PARAMS)) return null;
  const ok = (body: unknown, kind: Answer['for'] = 'page'): Answer => ({ status: 200, body, for: kind });
  const found = (body: unknown): Answer =>
    body ? ok(body) : { status: 404, body: { error: 'not found' }, for: 'page' };
  const after = (url.searchParams.get('after') ?? '').slice(0, 40);
  try {
    switch (url.pathname) {
      case '/v1/bills': {
        const f = filters(url);
        const q = (url.searchParams.get('q') ?? '').slice(0, 200).trim();
        if (f.congress === undefined && !f.ids && !f.sponsor && !q)
          throw new Refused('congress, ids, sponsor or q is required');
        return ok(q ? await searchBills(db, q, f) : await listBills(db, f));
      }
      case '/v1/bill':
        return found(await billPage(db, one(url, BILL_ID)));
      case '/v1/bill-positions': {
        const members = ids(url, 'members', MEMBER_ID, 20);
        return ok({ rows: members.length ? await positionsOnBill(db, one(url, BILL_ID), members) : [] });
      }
      case '/v1/vote':
        return found(await votePage(db, one(url, VOTE_ID)));
      case '/v1/votes':
        return ok({ rows: await listVotes(db, congressOf(url)) }, 'build');
      case '/v1/member-votes': {
        const members = ids(url, 'members', MEMBER_ID, 20);
        if (!members.length) throw new Refused('members is required');
        const limit = count(url, 'limit', 25, MAX_PAGE);
        return ok({ rows: await memberVotes(db, members, limit, count(url, 'offset', 0, 100_000)) });
      }
      case '/v1/congress/bills':
        return ok({ rows: await allBills(db, congressOf(url), after, LIST_PAGE), page: LIST_PAGE }, 'build');
      case '/v1/congress/whole-bills': {
        const asked = ids(url, 'ids', BILL_ID, WHOLE_PAGE);
        const what = asked.length ? { ids: asked } : { congress: congressOf(url), after, limit: WHOLE_PAGE };
        return ok({ rows: await wholeBills(db, what), page: WHOLE_PAGE }, 'build');
      }
      case '/v1/congress/referrals':
        return ok({ rows: await referrals(db, congressOf(url), after, LIST_PAGE), page: LIST_PAGE }, 'build');
      default:
        return ok(await memberStats(db, congressOf(url)), 'build');
    }
  } catch (error) {
    if (error instanceof Refused) return { status: 400, body: { error: error.message }, for: 'page' };
    throw error;
  }
}
