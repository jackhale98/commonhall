/**
 * The site's reads of state legislature data: each returns what the PostgREST query it
 * replaces returned (same columns, order and limits), so components only change where
 * they fetch from.
 */
import { billNumber } from '../../../site/src/lib/bill-number.ts';
import type { D1Database } from './d1.ts';

/** The fields of StateBill (site/src/lib/types.ts). */
export const LIST_COLUMNS =
  'id, state, session, identifier, title, chamber, latest_action_date, latest_action_text, primary_sponsor_id, primary_sponsor_name, openstates_url';

const ORDER = 'latest_action_date desc nulls last, id asc';

export const MAX_PAGE = 50;
export const MAX_IDS = 200;

/** A search term as one FTS5 phrase: substring match on title or identifier (trigram). */
function ftsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export interface ListOptions {
  state: string;
  /** Open States' session identifier ("194th"): bill numbers repeat from one to the next. */
  session: string;
  q?: string;
  limit: number;
  offset: number;
}

/**
 * The bills of one state session, most recently active first. Browsing leaves out filler
 * (reports and communications filed like bills); a search covers everything. Terms of
 * three or more characters use the trigram index; shorter ones scan the session's bills.
 * A bill number ("H123") names one bill, so it matches that number exactly, not H 1230.
 */
export async function listBills(db: D1Database, o: ListOptions): Promise<{ rows: unknown[]; total: number }> {
  const term = (o.q ?? '').replace(/\s+/g, ' ').trim();
  const number = billNumber(term);
  let where = 'state = ? and session = ?';
  const binds: unknown[] = [o.state, o.session];
  if (!term) {
    where += ' and filler = 0';
  } else {
    const match: string[] = [];
    if ([...term].length >= 3) {
      match.push('rowid in (select rowid from state_bills_fts where state_bills_fts match ?)');
      binds.push(number ? `title : ${ftsPhrase(term)}` : ftsPhrase(term));
    } else {
      match.push("title like ? escape '\\'");
      binds.push(likePattern(term));
      if (!number) {
        match.push("identifier like ? escape '\\'");
        binds.push(likePattern(term));
      }
    }
    if (number) {
      match.push('identifier = ?');
      binds.push(number);
    }
    where += ` and (${match.join(' or ')})`;
  }
  const [page, count] = await db.batch([
    db
      .prepare(`select ${LIST_COLUMNS} from state_bills where ${where} order by ${ORDER} limit ? offset ?`)
      .bind(...binds, o.limit, o.offset),
    db.prepare(`select count(*) as n from state_bills where ${where}`).bind(...binds),
  ]);
  return { rows: page!.results, total: Number((count!.results[0] as { n: number } | undefined)?.n ?? 0) };
}

/** Bills by id (followed bills, discussions), newest action first; at most MAX_IDS. */
export async function billsByIds(db: D1Database, ids: string[], state?: string): Promise<unknown[]> {
  const unique = [...new Set(ids)].slice(0, MAX_IDS);
  if (unique.length === 0) return [];
  const rows: { latest_action_date: string | null; id: string }[] = [];
  for (let i = 0; i < unique.length; i += 90) {
    const chunk = unique.slice(i, i + 90);
    const { results } = await db
      .prepare(
        `select ${LIST_COLUMNS} from state_bills where id in (${chunk.map(() => '?').join(', ')})` +
          (state ? ' and state = ?' : ''),
      )
      .bind(...chunk, ...(state ? [state] : []))
      .all<{ latest_action_date: string | null; id: string }>();
    rows.push(...results);
  }
  return rows.sort(
    (a, b) => (b.latest_action_date ?? '').localeCompare(a.latest_action_date ?? '') || a.id.localeCompare(b.id),
  );
}

/**
 * Bills in a state by identifier ("H 1234" and its spelling variants), from every session
 * held, most recent first; at most 20. The caller picks the session it wants.
 */
export async function billsByIdentifier(db: D1Database, state: string, identifiers: string[]): Promise<unknown[]> {
  const list = [...new Set(identifiers)].slice(0, 10);
  if (list.length === 0) return [];
  const { results } = await db
    .prepare(
      `select ${LIST_COLUMNS} from state_bills where state = ? and identifier in (${list.map(() => '?').join(', ')}) order by ${ORDER} limit 20`,
    )
    .bind(state, ...list)
    .all();
  return results;
}

/** One bill with its summary, subjects, sponsors, history and roll calls. */
export async function billDetail(db: D1Database, id: string): Promise<unknown | null> {
  const [bill, sponsors, actions, votes] = await db.batch([
    db.prepare(`select ${LIST_COLUMNS}, abstract, subjects from state_bills where id = ?`).bind(id),
    db
      .prepare('select seq, person_id, name, is_primary from state_bill_sponsors where bill_id = ? order by seq')
      .bind(id),
    db
      .prepare('select seq, action_date, description, chamber from state_bill_actions where bill_id = ? order by seq')
      .bind(id),
    db
      .prepare(
        'select id, vote_date, motion, result, chamber, yes, no, other from state_votes where bill_id = ? order by vote_date desc, id',
      )
      .bind(id),
  ]);
  const row = bill!.results[0] as (Record<string, unknown> & { subjects: string }) | undefined;
  if (!row) return null;
  return {
    bill: { ...row, subjects: JSON.parse(row.subjects || '[]') },
    sponsors: (sponsors!.results as { is_primary: number }[]).map((s) => ({ ...s, is_primary: Boolean(s.is_primary) })),
    actions: actions!.results,
    votes: votes!.results,
  };
}

/** How each legislator voted on one roll call, by name. */
export async function votePositions(db: D1Database, voteId: string): Promise<unknown[]> {
  const { results } = await db
    .prepare('select person_id, name, option from state_vote_positions where vote_id = ? order by name')
    .bind(voteId)
    .all();
  return results;
}

const LEGISLATOR_LIMIT = 500;

/**
 * A state legislator's record: bills they sponsored (from the sponsor lists, plus bills
 * where they are the primary sponsor), their floor votes, and party unity: on roll calls
 * where most Democrats and most Republicans voted on opposite sides, how often they
 * voted with their own party's majority (the method of the Postgres view
 * state_party_unity and the federal member_party_unity).
 */
export async function legislator(db: D1Database, personId: string): Promise<unknown> {
  const billColumns = 'b.id, b.session, b.identifier, b.title, b.latest_action_date, b.latest_action_text';
  const [sponsored, primary, votes, unity] = await db.batch([
    db
      .prepare(
        `select s.seq, s.is_primary, ${billColumns} from state_bill_sponsors s join state_bills b on b.id = s.bill_id ` +
          'where s.person_id = ? order by b.latest_action_date desc nulls last limit ?',
      )
      .bind(personId, LEGISLATOR_LIMIT),
    db
      .prepare(
        `select ${billColumns} from state_bills b where b.primary_sponsor_id = ? order by b.latest_action_date desc nulls last limit ?`,
      )
      .bind(personId, LEGISLATOR_LIMIT),
    db
      .prepare(
        'select p.option, v.id as vote_id, v.vote_date, v.motion, v.result, b.id as bill_id, b.identifier, b.title ' +
          'from state_vote_positions p join state_votes v on v.id = p.vote_id join state_bills b on b.id = v.bill_id ' +
          'where p.person_id = ? order by v.vote_date desc limit ?',
      )
      .bind(personId, LEGISLATOR_LIMIT),
    db
      .prepare(
        `with mine as (
           select vote_id, party, option from state_vote_positions
            where person_id = ? and option in ('yes', 'no') and party in ('Democratic', 'Republican')
         ),
         counts as (
           select p.vote_id,
                  sum(p.party = 'Democratic' and p.option = 'yes') as dy,
                  sum(p.party = 'Democratic' and p.option = 'no') as dn,
                  sum(p.party = 'Republican' and p.option = 'yes') as ry,
                  sum(p.party = 'Republican' and p.option = 'no') as rn
             from state_vote_positions p
            where p.vote_id in (select vote_id from mine) and p.option in ('yes', 'no')
            group by p.vote_id
         ),
         party_line as (
           select vote_id,
                  case when dy > dn then 'yes' when dy < dn then 'no' end as d,
                  case when ry > rn then 'yes' when ry < rn then 'no' end as r
             from counts
         )
         select count(*) as party_votes,
                coalesce(sum(m.option = case m.party when 'Democratic' then pl.d else pl.r end), 0) as with_party
           from mine m join party_line pl on pl.vote_id = m.vote_id
          where pl.d is not null and pl.r is not null and pl.d <> pl.r`,
      )
      .bind(personId),
  ]);
  const u = unity!.results[0] as { party_votes: number; with_party: number } | undefined;
  return {
    sponsored: (sponsored!.results as { is_primary: number }[]).map((s) => ({
      ...s,
      is_primary: Boolean(s.is_primary),
    })),
    primary: primary!.results,
    votes: votes!.results,
    unity: u && u.party_votes > 0 ? u : null,
  };
}

/** Massachusetts and Connecticut bills worth a prebuilt page, every session (see ingest.ts isNotable). */
export async function notableBills(db: D1Database): Promise<unknown[]> {
  const { results } = await db
    .prepare(`select ${LIST_COLUMNS} from state_bills where notable = 1 order by state, id`)
    .all();
  return results;
}

/**
 * How many bills are stored per state and session, the newest update among them, and the
 * database's size in bytes (the health check watches it: docs/decisions.md §146).
 */
export async function coverage(db: D1Database): Promise<{ rows: unknown[]; bytes: number | null }> {
  const { results, meta } = await db
    .prepare(
      'select state, session, count(*) as loaded, max(updated_at) as newest_update from state_bills group by state, session order by state, session',
    )
    .all();
  return { rows: results, bytes: meta?.size_after ?? null };
}
