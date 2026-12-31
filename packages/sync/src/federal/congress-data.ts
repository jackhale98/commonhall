/**
 * Sends Congress's bills, roll calls and members to the data Worker (Cloudflare D1,
 * docs/decisions.md §148). Triggers note every changed item in private.congress_queue
 * (migration 090); each run sends whole items in the order they changed and clears only what
 * it sent, so a crash resends and a change made meanwhile stays queued. Supabase later thins
 * past Congresses (trim_past_congresses); an item thinned here is never sent again, so D1
 * keeps the full one. No upstream requests.
 */
import { HttpClient, type FetchLike } from '@civic/congress-client';
import type { Sql } from '../db.ts';
import type { JobRun } from '../job.ts';

export const CONGRESS_DATA_JOB = 'congress-data';

export interface CongressDataCursor extends Record<string, unknown> {
  /** Items sent so far. Its presence tells the trim that D1 gets a copy. */
  sent?: number;
  /** The day (UTC) the counts were last compared. */
  compared?: string;
}

/** Items per request. A House vote is about 25 kB, a bill 10 kB. */
const BATCH = 30;
/** A change that waited this long means the job is not keeping up. */
const LATE = '1 day';

export interface CongressDataOptions {
  /** e.g. https://data.commonhall.org */
  baseUrl: string;
  /** The Worker's INGEST_TOKEN. */
  token: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

interface Counts {
  congress: number;
  bills: number;
  votes: number;
  positions: number;
}

export class CongressDataClient {
  private readonly http: HttpClient;
  private readonly baseUrl: string;

  constructor(options: CongressDataOptions) {
    if (!options.token) throw new Error('CongressDataClient requires a token');
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.http = new HttpClient({
      fetch: options.fetch,
      sleep: options.sleep,
      maxAttempts: 3,
      headers: { authorization: `Bearer ${options.token}` },
    });
  }

  private async post<T>(path: string, body: string): Promise<T> {
    const response = await this.http.post(`${this.baseUrl}${path}`, body, 'application/json', 'application/json');
    return (await response.json()) as T;
  }

  /** Send a batch as Postgres wrote it (JSON text); returns rows written. */
  async ingest(batch: string): Promise<number> {
    return (await this.post<{ written: number }>('/v1/ingest/congress', batch)).written;
  }

  async counts(): Promise<Counts[]> {
    return (await this.post<{ rows: Counts[] }>('/v1/ingest/congress-coverage', '{}')).rows;
  }
}

interface Queued {
  kind: 'bill' | 'vote' | 'member';
  id: string;
  mark: string;
}

/** Whole items as the Worker's ingest takes them, written by Postgres so the function parses nothing. */
async function batchBody(sql: Sql, items: Queued[]): Promise<string> {
  const ids = (kind: Queued['kind']) => items.filter((i) => i.kind === kind).map((i) => i.id);
  const [row] = await sql<{ body: string }[]>`
    select json_build_object(
      'members', (
        select coalesce(json_agg(m), '[]') from (
          select bioguide_id, name, sort_name, party, party_name, state, district, chamber, current, photo_url,
                 website, phone, office, contact_form, social
            from public.members where bioguide_id = any(${ids('member')}::text[])) m),
      'bills', (
        select coalesce(json_agg(x), '[]') from (
          select b.id, b.congress, b.bill_type, b.number, b.origin_chamber, b.title, b.short_title, b.introduced_date,
                 b.sponsor_id, b.policy_area, b.latest_action_date, b.latest_action_text, b.status, b.text_url,
                 b.congress_gov_url, b.law_number, b.update_date, b.cosponsors_count, b.constitution_refs, b.summary_text,
                 (select coalesce(json_agg(s.subject order by s.subject), '[]')
                    from public.bill_subjects s where s.bill_id = b.id) as subjects,
                 (select coalesce(json_agg(json_build_object(
                           'bill_id', c.bill_id, 'committee_code', c.committee_code, 'committee_name', c.committee_name,
                           'referred_date', c.referred_date, 'reported_date', c.reported_date,
                           'last_action_date', c.last_action_date, 'last_action_text', c.last_action_text)
                           order by c.committee_code), '[]')
                    from public.bill_committees c where c.bill_id = b.id) as committees,
                 (select coalesce(json_agg(json_build_object(
                           'member_id', c.member_id, 'sponsored_date', c.sponsored_date,
                           'withdrawn_date', c.withdrawn_date, 'is_original', c.is_original)
                           order by c.sponsored_date, c.member_id), '[]')
                    from public.bill_cosponsors c where c.bill_id = b.id) as cosponsors,
                 (select coalesce(json_agg(json_build_object(
                           'seq', a.seq, 'action_date', a.action_date, 'text', a.text, 'chamber', a.chamber,
                           'source_system', a.source_system, 'action_time', a.action_time,
                           'action_code', a.action_code, 'action_type', a.action_type) order by a.seq), '[]')
                    from public.bill_actions a where a.bill_id = b.id) as actions
            from public.bills b where b.id = any(${ids('bill')}::text[])) x),
      'votes', (
        select coalesce(json_agg(json_build_object(
                 'vote', to_jsonb(v) - 'created_at',
                 'positions', (select coalesce(json_agg(json_build_object(
                                 'member_id', p.member_id, 'position', p.position, 'party', p.party)
                                 order by p.member_id), '[]')
                                 from public.vote_positions p where p.vote_id = v.id))), '[]')
          from public.votes v where v.id = any(${ids('vote')}::text[]))
    )::text as body`;
  return row!.body;
}

/**
 * Forget queued items that Supabase no longer holds whole: past Congresses' bills whose
 * actions or cosponsors were trimmed, and roll calls without their positions.
 */
async function dropTrimmed(sql: Sql): Promise<number> {
  const bills = await sql`
    delete from private.congress_queue q using public.bills b
     where q.kind = 'bill' and b.id = q.id and b.congress < private.kept_congress()
       and ((b.actions_count > 0 and not exists (select 1 from public.bill_actions a where a.bill_id = b.id))
         or (b.cosponsors_count > 0 and not exists (select 1 from public.bill_cosponsors c where c.bill_id = b.id)))
     returning 1`;
  const votes = await sql`
    delete from private.congress_queue q using public.votes v
     where q.kind = 'vote' and v.id = q.id and v.congress < private.kept_congress()
       and v.yea_total + v.nay_total + v.present_total + v.not_voting_total > 0
       and not exists (select 1 from public.vote_positions p where p.vote_id = v.id)
     returning 1`;
  return bills.length + votes.length;
}

/** The counts per Congress that differ between Supabase and D1, for the Congresses still whole here. */
async function differences(sql: Sql, client: CongressDataClient): Promise<string[]> {
  const theirs = new Map((await client.counts()).map((c) => [c.congress, c]));
  const ours = await sql<Counts[]>`
    select b.congress::int, b.bills, coalesce(v.votes, 0) as votes, coalesce(v.positions, 0) as positions
      from (select congress, count(*)::int as bills from public.bills
             where congress >= private.kept_congress() group by congress) b
      left join (select v.congress, count(distinct v.id)::int as votes, count(p.vote_id)::int as positions
                   from public.votes v left join public.vote_positions p on p.vote_id = v.id
                  group by v.congress) v on v.congress = b.congress`;
  return ours.flatMap((o) =>
    (['bills', 'votes', 'positions'] as const)
      .filter((k) => Number(theirs.get(o.congress)?.[k] ?? 0) !== o[k])
      .map((k) => `${o.congress}th ${k}: ${o[k]} here, ${Number(theirs.get(o.congress)?.[k] ?? 0)} in D1`),
  );
}

const waiting = async (sql: Sql): Promise<number> =>
  (await sql<{ n: number }[]>`select count(*)::int as n from private.congress_queue`)[0]!.n;

export async function sendCongressData(
  run: JobRun<CongressDataCursor>,
  client: CongressDataClient | undefined,
  now: () => Date = () => new Date(),
): Promise<CongressDataCursor> {
  const { sql } = run;
  let cursor: CongressDataCursor = { ...run.cursor };
  if (!client) {
    // A deployment without a data Worker. Once one has been used, missing settings are a fault.
    if (cursor.sent) throw new Error('STATE_DATA_URL or STATE_DATA_TOKEN is no longer set');
    run.log('no data Worker configured; changes stay queued');
    return cursor;
  }

  const dropped = await dropTrimmed(sql);
  let sent = 0;
  while (!run.outOfTime()) {
    const items = await sql<Queued[]>`
      select kind, id, mark::text from private.congress_queue order by queued_at, kind, id limit ${BATCH}`;
    if (items.length === 0) break;
    run.rowsWritten += await client.ingest(await batchBody(sql, items));
    await sql`
      delete from private.congress_queue q
       using unnest(${items.map((i) => i.kind)}::text[], ${items.map((i) => i.id)}::text[], ${items.map((i) => i.mark)}::bigint[])
             as s (kind, id, mark)
       where q.kind = s.kind and q.id = s.id and q.mark = s.mark`;
    sent += items.length;
    cursor = { ...cursor, sent: (cursor.sent ?? 0) + items.length };
    await run.checkpoint(cursor);
  }
  const left = await waiting(sql);
  run.log('congress-data', { sent, dropped, left });

  const today = now().toISOString().slice(0, 10);
  if (left === 0 && cursor.compared !== today) {
    const wrong = await differences(sql, client);
    // Something written since the queue was empty explains a difference; the next run looks again.
    if (wrong.length === 0) cursor = { ...cursor, compared: today };
    else if ((await waiting(sql)) === 0)
      throw new Error(`D1 differs (repair: select private.queue_all_congress()): ${wrong.join('; ')}`);
  }
  const [late] = await sql`
    select 1 from private.congress_queue where queued_at < now() - ${LATE}::interval limit 1`;
  if (late) throw new Error(`changes to Congress have waited over ${LATE} to reach D1 (${left} left)`);
  return cursor;
}
