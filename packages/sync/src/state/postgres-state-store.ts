/**
 * State bills in Supabase's Postgres, each page also sent to the data Worker (D1). It goes, with
 * its tables, once the sync Worker has taken the job over (docs/decisions.md §157).
 */
import type { OSBill, OSSession } from '@civic/congress-client';
import { upsertIfChanged, type AnySql, type Sql } from '../db.ts';
import { toDate } from '../text.ts';
import { writeFeedEvents } from '../federal/events.ts';
import type { JobRun } from '../job.ts';
import { keptTargets } from '../kept.ts';
import { openStatesSyncUsed } from './reps.ts';
import type { StateDataClient } from './state-data.ts';
import {
  FIRST_CLASS_STATES,
  OPENSTATES_API,
  STATE_JOB,
  stateBillActionRows,
  stateBillEvents,
  stateBillRow,
  stateBillSponsorRows,
  stateDataItems,
  stateVoteRows,
  syncStateBills,
  type StateCursor,
  type StateStore,
  type SyncStateOptions,
} from './sync-state.ts';

async function billsShort(sql: Sql, state: string, session: string) {
  const [row] = await sql<{ total: number; held: number }[]>`
    select c.reported_total::int as total,
           (select count(*)::int from public.state_bills b where b.state = c.state and b.session = c.session) as held
      from public.state_bill_counts c where c.state = ${state} and c.session = ${session}`;
  return { short: row ? Math.max(0, row.total - row.held) : 0, total: row?.total ?? 0 };
}

/** Replace a bill's child rows when they have changed; returns rows written. */
async function replaceChildren(
  tx: AnySql,
  table: string,
  billId: string,
  rows: Record<string, unknown>[],
  key: (r: Record<string, unknown>) => string,
  columns: string,
): Promise<number> {
  const existing = await tx.unsafe(`select ${columns} from ${table} where bill_id = $1 order by seq`, [billId]);
  if ((existing as Record<string, unknown>[]).map(key).join('\n') === rows.map(key).join('\n')) return 0;
  await tx.unsafe(`delete from ${table} where bill_id = $1`, [billId]);
  if (rows.length) await tx`insert into ${tx(table)} ${tx(rows as never)}`;
  return rows.length;
}

/** Replace a bill's sponsors when the list has changed; returns rows written. */
async function writeSponsors(tx: AnySql, billId: string, rows: Record<string, unknown>[]): Promise<number> {
  const key = (r: Record<string, unknown>) => `${r.person_id ?? ''}|${r.name}|${r.is_primary}`;
  const existing = await tx<Record<string, unknown>[]>`
    select person_id, name, is_primary from public.state_bill_sponsors where bill_id = ${billId} order by seq`;
  if (existing.map(key).join('\n') === rows.map(key).join('\n')) return 0;
  await tx`delete from public.state_bill_sponsors where bill_id = ${billId}`;
  if (rows.length) await tx`insert into public.state_bill_sponsors ${tx(rows as never)}`;
  return rows.length;
}

/** Replace a bill's roll calls when the set or any count has changed. */
async function writeVotes(tx: AnySql, billId: string, votes: ReturnType<typeof stateVoteRows>): Promise<number> {
  const key = (v: Record<string, unknown>) => `${v.id}|${v.yes}|${v.no}|${v.other}`;
  const existing = await tx<Record<string, unknown>[]>`
    select id, yes, no, other from public.state_votes where bill_id = ${billId} order by id`;
  const next = votes.map((v) => v.vote).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (existing.map(key).join('\n') === next.map(key).join('\n')) return 0;
  await tx`delete from public.state_votes where bill_id = ${billId}`;
  let written = 0;
  for (const v of votes) {
    await tx`insert into public.state_votes ${tx(v.vote as never)}`;
    if (v.positions.length) await tx`insert into public.state_vote_positions ${tx(v.positions as never)}`;
    written += 1 + v.positions.length;
  }
  return written;
}

/** Most bills sent to the data Worker in one request (its limit is 50). */
const STATE_DATA_BATCH = 25;

async function writeStateData(sql: Sql, stateData: StateDataClient | undefined, bills: OSBill[]): Promise<void> {
  if (!stateData) return;
  const items = await stateDataItems(bills, async (people) => {
    const rows = await sql<{ id: string; party: string | null }[]>`
      select id, party from public.state_legislators where id = any(${people}::text[])`;
    return new Map(rows.map((r) => [r.id, r.party]));
  });
  for (let i = 0; i < items.length; i += STATE_DATA_BATCH) {
    await stateData.ingestBills(items.slice(i, i + STATE_DATA_BATCH));
  }
}

async function writeStateBills(
  sql: Sql,
  bills: OSBill[],
  filled: boolean,
  stateData?: StateDataClient,
): Promise<number> {
  const rows = bills.map(stateBillRow).filter((r): r is Record<string, unknown> => r !== null);
  if (rows.length === 0) return 0;
  const previous = new Map(
    (
      await sql<{ id: string; latest_action_date: string | null; latest_action_text: string | null }[]>`
        select id, to_char(latest_action_date, 'YYYY-MM-DD') as latest_action_date, latest_action_text
          from public.state_bills where id = any(${rows.map((r) => r.id as string)}::text[])`
    ).map((r) => [r.id, r]),
  );
  const byId = new Map(bills.map((b) => [b.id, b]));
  let written = 0;
  await sql.begin(async (tx) => {
    for (const row of rows) {
      if (await upsertIfChanged(tx, 'public.state_bills', ['id'], row)) written += 1;
      const bill = byId.get(row.id as string);
      // Co-sponsors, histories and votes for first-class states only, to keep the database small.
      if (bill && FIRST_CLASS_STATES.includes(row.state as string)) {
        if (bill.sponsorships) written += await writeSponsors(tx, bill.id, stateBillSponsorRows(bill));
        if (bill.actions) {
          written += await replaceChildren(
            tx,
            'public.state_bill_actions',
            bill.id,
            stateBillActionRows(bill),
            (r) => `${String(r.action_date ?? '')}|${r.description}`,
            "to_char(action_date, 'YYYY-MM-DD') as action_date, description",
          );
        }
        if (bill.votes) written += await writeVotes(tx, bill.id, stateVoteRows(bill, row.state as string));
      }
      written += await writeFeedEvents(tx, stateBillEvents(row, previous.get(row.id as string), filled));
    }
  });
  await writeStateData(sql, stateData, bills);
  return written;
}

async function hasActions(sql: Sql, state: string, session: string): Promise<boolean> {
  const [row] = await sql<{ any: boolean }[]>`
    select exists (
      select 1 from public.state_bills b
       where b.state = ${state} and b.session = ${session}
         and exists (select 1 from public.state_bill_actions a where a.bill_id = b.id)
    ) as any`;
  return Boolean(row?.any);
}

function postgresStateStore(sql: Sql, stateData?: StateDataClient): StateStore {
  return {
    async saveSessions(state: string, sessions: OSSession[]) {
      for (const x of sessions) {
        await sql`
          insert into public.state_sessions (state, identifier, name, classification, start_date, end_date)
          values (${state}, ${x.identifier}, ${x.name ?? null}, ${x.classification ?? null},
                  ${toDate(x.start_date)}, ${toDate(x.end_date)})
          on conflict (state, identifier) do update set
            name = excluded.name, classification = excluded.classification,
            start_date = excluded.start_date, end_date = excluded.end_date`;
      }
    },
    // Drop the old session's bills, except those people follow, discuss or asked to discuss
    // (CLAUDE.md rule 5): they keep their pages and the follows and discussions keep their target.
    async startSession(state, session) {
      const kept = await keptTargets(sql, 'state_bill');
      const removed = await sql`
        delete from public.state_bills
         where state = ${state} and session <> ${session} and id <> all(${[...kept]}::text[]) returning 1`;
      return removed.length;
    },
    async demand() {
      const wanted = await sql<{ state: string; n: number }[]>`
        select state, count(*)::int as n from (
          select b.state from private.kept_items f join public.state_bills b on f.target_type = 'state_bill' and b.id = f.target_id
          union all
          select l.state from private.kept_items f join public.state_legislators l on f.target_type = 'state_legislator' and l.id = f.target_id
          union all
          select state from public.profiles where state is not null
        ) s group by state`;
      return new Map(wanted.map((w) => [w.state, w.n]));
    },
    short: (state, session) => billsShort(sql, state, session),
    async recordTotal(state, session, total) {
      await sql`
        insert into public.state_bill_counts (state, session, reported_total, checked_at)
        values (${state}, ${session}, ${total}, now())
        on conflict (state) do update set session = excluded.session, reported_total = excluded.reported_total,
          checked_at = excluded.checked_at`;
    },
    hasActions: (state, session) => hasActions(sql, state, session),
    writeBills: (bills, filled) => writeStateBills(sql, bills, filled, stateData),
  };
}

/** Supabase's cursor once the sync Worker has the job. */
type HandedOver = StateCursor & { moved?: boolean };

/**
 * The sync as Supabase runs it, until the sync Worker takes it over: each run offers it the
 * cursor first, and once it is taken this one never reads Open States again. A failed write to
 * the data Worker fails the run before the cursor moves, so the next run writes the page again.
 */
export async function syncStates(
  run: JobRun<StateCursor>,
  { stateData, ...options }: SyncStateOptions & { stateData?: StateDataClient },
): Promise<HandedOver> {
  const cursor = run.cursor as HandedOver;
  if (!cursor.moved && stateData) {
    const used = { [OPENSTATES_API]: await openStatesSyncUsed(run.sql) };
    cursor.moved = await stateData.handOver(STATE_JOB, cursor, used);
  }
  if (cursor.moved) {
    run.log('the sync Worker runs this job now');
    return cursor;
  }
  delete cursor.moved;
  return syncStateBills(run, postgresStateStore(run.sql, stateData), options);
}
