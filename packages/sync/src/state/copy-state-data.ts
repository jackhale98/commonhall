/**
 * One-time copy of the state legislature tables from Postgres to the data Worker (D1),
 * docs/decisions.md §133. Run from the "Copy state data to D1" workflow while the hourly
 * sync writes to both. It reads bills in id order, 25 at a time with their detail, and
 * checkpoints after each batch, so a stopped run picks up where it left off; a repeated
 * batch writes nothing (the Worker writes only what changed and ignores bills older
 * than the ones it holds). No upstream requests.
 */
import type { JobRun } from '../job.ts';
import { FIRST_CLASS_STATES } from './sync-state.ts';
import type { IngestItem, StateDataClient } from './state-data.ts';

export const COPY_STATE_DATA_JOB = 'copy-state-data';

export interface CopyStateDataCursor extends Record<string, unknown> {
  /** The last bill id copied. */
  after?: string;
  done?: boolean;
  copied?: number;
}

const BATCH = 25;

type Row = Record<string, unknown>;

function group(rows: Row[], key: string): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  for (const { [key]: id, ...rest } of rows) out.set(String(id), [...(out.get(String(id)) ?? []), rest]);
  return out;
}

/** A batch of stored bills as the Worker's ingest takes them. */
export async function copyBatch(run: JobRun<CopyStateDataCursor>, after: string): Promise<IngestItem[]> {
  const { sql } = run;
  const bills = await sql<Row[]>`
    select id, state, session, identifier, title, chamber, classification,
           first_action_date::text, latest_action_date::text, latest_action_text, latest_passage_date::text,
           primary_sponsor_id, primary_sponsor_name, openstates_url,
           to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"') as updated_at,
           subjects, abstract
      from public.state_bills
     where id > ${after}
     order by id
     limit ${BATCH}`;
  if (bills.length === 0) return [];
  const detailed = bills.filter((b) => FIRST_CLASS_STATES.includes(b.state as string)).map((b) => b.id as string);
  const [sponsors, actions, votes, positions] = detailed.length
    ? await Promise.all([
        sql<Row[]>`
          select bill_id, seq, person_id, name, is_primary, classification
            from public.state_bill_sponsors where bill_id = any(${detailed}::text[]) order by bill_id, seq`,
        sql<Row[]>`
          select bill_id, seq, action_date::text, description, chamber, classification
            from public.state_bill_actions where bill_id = any(${detailed}::text[]) order by bill_id, seq`,
        sql<Row[]>`
          select bill_id, id, state, vote_date::text, motion, result, chamber, yes, no, other
            from public.state_votes where bill_id = any(${detailed}::text[]) order by bill_id, id`,
        sql<Row[]>`
          select p.vote_id, p.seq, p.person_id, p.name, p.option, l.party
            from public.state_vote_positions p
            join public.state_votes v on v.id = p.vote_id
            left join public.state_legislators l on l.id = p.person_id
           where v.bill_id = any(${detailed}::text[])
           order by p.vote_id, p.seq`,
      ])
    : [[], [], [], []];
  const sponsorsBy = group(sponsors, 'bill_id');
  const actionsBy = group(actions, 'bill_id');
  const votesBy = group(votes, 'bill_id');
  const positionsBy = group(positions, 'vote_id');
  return bills.map((bill) => {
    const id = bill.id as string;
    const item: IngestItem = { bill };
    if (detailed.includes(id)) {
      item.sponsors = sponsorsBy.get(id) ?? [];
      item.actions = actionsBy.get(id) ?? [];
      item.votes = (votesBy.get(id) ?? []).map((vote) => ({
        vote,
        positions: positionsBy.get(vote.id as string) ?? [],
      }));
    }
    return item;
  });
}

export async function copyStateData(
  run: JobRun<CopyStateDataCursor>,
  stateData: StateDataClient,
): Promise<CopyStateDataCursor> {
  const cursor: CopyStateDataCursor = { ...run.cursor };
  if (cursor.done) {
    run.log('copy-state-data: already finished; clear its cursor to copy again');
    return cursor;
  }
  // At least one batch per run, then until the time limit.
  do {
    const items = await copyBatch(run, cursor.after ?? '');
    if (items.length === 0) {
      cursor.done = true;
      break;
    }
    run.rowsWritten += await stateData.ingestBills(items);
    cursor.after = items.at(-1)!.bill.id as string;
    cursor.copied = (cursor.copied ?? 0) + items.length;
    await run.checkpoint(cursor);
  } while (!run.outOfTime());
  run.log('copy-state-data', { copied: cursor.copied ?? 0, done: Boolean(cursor.done) });
  return cursor;
}
