/**
 * State bills from Open States, hourly. What to read and when is packages/sync's
 * (state/sync-state.ts); this is where it goes: the tables the data Worker reads.
 */
import { OpenStatesClient, type OSBill } from '@civic/congress-client';
import type { FeedEventRow } from '../../../packages/sync/src/federal/events.ts';
import {
  GEO_DAILY_SHARE,
  OPENSTATES_API,
  OPENSTATES_DAILY,
  stateBillEvents,
  stateDataItems,
  syncStateBills,
  type StateCursor,
  type StateStore,
  type SyncStateOptions,
} from '../../../packages/sync/src/state/sync-state.ts';
import { toDate } from '../../../packages/sync/src/text.ts';
import type { D1Database, D1PreparedStatement } from '../../data/src/d1.ts';
import { KEPT } from '../../data/src/discussions.ts';
import { ingestBills, type BillBatchItem } from '../../data/src/ingest.ts';
import { FIRST_OWN_EVENT, type Report } from '../../data/src/jobs.ts';
import type { Env } from './index.ts';
import type { Job } from './jobs.ts';

/** Bills written in one transaction. */
const BATCH = 25;

/** Add an event unless it is there already, also as a copy from Supabase. */
function addEvent(db: D1Database, e: FeedEventRow): D1PreparedStatement {
  return db
    .prepare(
      `insert into feed_events (id, target_type, target_id, kind, member_type, member_id, occurred_at, summary, payload, dedupe_key)
       select coalesce((select max(id) from feed_events where id >= ${FIRST_OWN_EVENT}), ${FIRST_OWN_EVENT - 1}) + 1,
              ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
        where not exists (select 1 from feed_events where dedupe_key = ?9)`,
    )
    .bind(
      e.target_type,
      e.target_id,
      e.kind,
      e.member_type,
      e.member_id,
      // As Postgres writes times, so the copies and these sort together as text.
      e.occurred_at.replace(/\.\d+Z$/, '+00:00'),
      e.summary,
      JSON.stringify(e.payload),
      e.dedupe_key,
    );
}

export function d1StateStore(db: D1Database): StateStore {
  const partiesOf = async (people: string[]) => {
    const { results } = await db
      .prepare('select id, party from state_legislators where id in (select value from json_each(?))')
      .bind(JSON.stringify(people))
      .all<{ id: string; party: string | null }>();
    return new Map(results.map((r) => [r.id, r.party]));
  };
  return {
    async saveSessions(state, sessions) {
      if (sessions.length === 0) return;
      await db.batch(
        sessions.map((x) =>
          db
            .prepare(
              `insert into state_sessions as t (state, identifier, name, classification, start_date, end_date)
               values (?, ?, ?, ?, ?, ?)
               on conflict (state, identifier) do update set name = excluded.name,
                 classification = excluded.classification, start_date = excluded.start_date, end_date = excluded.end_date
               where (t.name, t.classification, t.start_date, t.end_date)
                     is not (excluded.name, excluded.classification, excluded.start_date, excluded.end_date)`,
            )
            .bind(
              state,
              x.identifier,
              x.name ?? null,
              x.classification ?? null,
              toDate(x.start_date),
              toDate(x.end_date),
            ),
        ),
      );
    },
    // Every session stays (decisions §146), so nothing anyone follows can be dropped.
    startSession: async () => 0,
    async demand() {
      const { results } = await db
        .prepare(
          `with kept as (${KEPT})
           select state, count(*) as n from (
             select b.state from kept k join state_bills b on b.id = k.id where k.type = 'state_bill'
             union all
             select l.state from kept k join state_legislators l on l.id = k.id where k.type = 'state_legislator'
           ) group by state`,
        )
        .all<{ state: string; n: number }>();
      return new Map(results.map((r) => [r.state, r.n]));
    },
    async short(state, session) {
      const row = await db
        .prepare(
          `select c.reported_total as total,
                  (select count(*) from state_bills b where b.state = c.state and b.session = c.session) as held
             from state_bill_counts c where c.state = ? and c.session = ?`,
        )
        .bind(state, session)
        .first<{ total: number; held: number }>();
      return { short: row ? Math.max(0, row.total - row.held) : 0, total: row?.total ?? 0 };
    },
    async recordTotal(state, session, total) {
      await db
        .prepare(
          `insert into state_bill_counts (state, session, reported_total, checked_at) values (?, ?, ?, ?)
           on conflict (state) do update set session = excluded.session, reported_total = excluded.reported_total,
             checked_at = excluded.checked_at`,
        )
        .bind(state, session, total, new Date().toISOString())
        .run();
    },
    async hasActions(state, session) {
      const row = await db
        .prepare(
          `select 1 as found from state_bills b where b.state = ? and b.session = ?
              and exists (select 1 from state_bill_actions a where a.bill_id = b.id) limit 1`,
        )
        .bind(state, session)
        .first();
      return row !== null;
    },
    async writeBills(bills: OSBill[], filled: boolean) {
      const items = (await stateDataItems(bills, partiesOf)) as unknown as BillBatchItem[];
      let written = 0;
      for (let i = 0; i < items.length; i += BATCH) {
        // A bill and the news of it go in together: a crash can't leave one without the other.
        const result = await ingestBills(db, items.slice(i, i + BATCH), (fresh, previous) =>
          fresh.flatMap(({ bill }) =>
            stateBillEvents({ ...bill }, previous[bill.id], filled).map((e) => addEvent(db, e)),
          ),
        );
        written += result.written;
      }
      return written;
    },
  };
}

/** What is held: the newest change, and each state's bills against Open States' count. */
export async function stateReport(db: D1Database): Promise<Report> {
  const { results } = await db
    .prepare(
      `select c.state, c.reported_total as expected, c.checked_at as counted_at, count(b.id) as held,
              max(b.updated_at) as newest
         from state_bill_counts c left join state_bills b on b.state = c.state and b.session = c.session
        group by c.state order by c.state`,
    )
    .all<{ state: string; expected: number; counted_at: string; held: number; newest: string | null }>();
  const coverage = results.map(({ state, newest, ...r }) => ({
    source: `state-bills:${state}`,
    ...r,
    newest: newest?.slice(0, 10) ?? null,
  }));
  const newest = coverage.reduce<string | null>((a, c) => (c.newest && (!a || c.newest > a) ? c.newest : a), null);
  return { data: [{ name: 'state-bills', label: 'State bills', newest, maxAgeDays: 7 }], coverage };
}

/** `options` is for tests: a stand-in for Open States, and the time. */
export function stateJob(
  env: Env,
  options: Partial<ConstructorParameters<typeof OpenStatesClient>[0]> & Omit<SyncStateOptions, 'client'> = {},
): Job<StateCursor> {
  const { now, pagesPerState, states, ...client } = options;
  return {
    missing: env.OPENSTATES_API_KEY ? null : 'OPENSTATES_API_KEY',
    api: OPENSTATES_API,
    // Address lookups count theirs in Supabase, against a limit of their own.
    daily: OPENSTATES_DAILY - GEO_DAILY_SHARE,
    perRun: 200,
    // About 17 requests, seven seconds apart (§153), so a day's share lasts the day.
    timeLimitMs: 120_000,
    run: (run) =>
      syncStateBills(run, d1StateStore(env.DB), {
        client: new OpenStatesClient({
          maxAttempts: 3,
          ...client,
          apiKey: env.OPENSTATES_API_KEY!,
          budget: run.budget,
        }),
        now,
        pagesPerState,
        states,
      }),
    report: () => stateReport(env.DB),
  };
}
