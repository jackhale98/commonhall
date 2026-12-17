/**
 * Writes from the state sync (packages/sync/src/state/sync-state.ts), sent to the
 * Worker's token-protected /ingest endpoints. Each batch is written in one D1
 * transaction and only what changed is written, like upsertIfChanged in Postgres, so a
 * rerun after a crash writes nothing twice (CLAUDE.md rule 4).
 */
import { STATE_BILL_FILLER } from '../../../site/src/lib/state-filler.ts';
import { MAX_BINDINGS, type D1Database, type D1PreparedStatement } from './d1.ts';

export interface StateBillIn {
  id: string;
  state: string;
  session: string;
  identifier: string;
  title: string;
  chamber: string | null;
  classification: string | null;
  first_action_date: string | null;
  latest_action_date: string | null;
  latest_action_text: string | null;
  latest_passage_date: string | null;
  primary_sponsor_id: string | null;
  primary_sponsor_name: string | null;
  openstates_url: string | null;
  updated_at: string | null;
  subjects: string[];
  /** Only sent when the sync asked Open States for it; otherwise the stored one stays. */
  abstract?: string | null;
}

export interface SponsorIn {
  seq: number;
  person_id: string | null;
  name: string;
  is_primary: boolean;
  classification: string | null;
}

export interface ActionIn {
  seq: number;
  action_date: string | null;
  description: string;
  chamber: string | null;
  classification: string[];
}

export interface VoteIn {
  vote: {
    id: string;
    state: string;
    vote_date: string | null;
    motion: string | null;
    result: string | null;
    chamber: string | null;
    yes: number;
    no: number;
    other: number;
  };
  positions: { seq: number; person_id: string | null; name: string; option: string; party: string | null }[];
}

/** One bill and, for first-class states, the detail that came with it (absent: left as stored). */
export interface BillBatchItem {
  bill: StateBillIn;
  sponsors?: SponsorIn[];
  actions?: ActionIn[];
  votes?: VoteIn[];
}

export interface Previous {
  latest_action_date: string | null;
  latest_action_text: string | null;
}

export interface IngestResult {
  /** Rows written (bills, child rows), as the Postgres path counts them. */
  written: number;
  /** What each bill's latest action was before this batch (absent: a new bill). */
  previous: Record<string, Previous>;
}

/**
 * Bills worth a prebuilt page (the Postgres view state_bills_prerender's rule for the
 * first-class states): Massachusetts and Connecticut bills that passed a chamber or
 * moved out of committee. Bills people discuss or follow are added at build time.
 */
const NOTABLE: Record<string, RegExp> = {
  MA: /(reported|passed|enacted|signed|chapter|ought to pass|accompanied a new draft|third reading|engrossed)/i,
  CT: /(passed|public act|special act|signed|vetoed|transmitted to the governor)/i,
};

export function isNotable(bill: Pick<StateBillIn, 'state' | 'latest_passage_date' | 'latest_action_text'>): boolean {
  const rule = NOTABLE[bill.state];
  if (!rule) return false;
  return Boolean(bill.latest_passage_date) || rule.test(bill.latest_action_text ?? '');
}

const BILL_COLUMNS = [
  'id',
  'state',
  'session',
  'identifier',
  'title',
  'chamber',
  'classification',
  'first_action_date',
  'latest_action_date',
  'latest_action_text',
  'latest_passage_date',
  'primary_sponsor_id',
  'primary_sponsor_name',
  'openstates_url',
  'updated_at',
  'subjects',
  'filler',
  'notable',
] as const;

const SPONSOR_COLUMNS = ['bill_id', 'seq', 'person_id', 'name', 'is_primary', 'classification'];
const ACTION_COLUMNS = ['bill_id', 'seq', 'action_date', 'description', 'chamber', 'classification'];
const VOTE_COLUMNS = ['id', 'bill_id', 'state', 'vote_date', 'motion', 'result', 'chamber', 'yes', 'no', 'other'];
const POSITION_COLUMNS = ['vote_id', 'seq', 'person_id', 'name', 'option', 'party'];

/** Most bills a batch may carry: one Open States page is 20. */
export const MAX_BATCH = 50;

function billValues(bill: StateBillIn): { columns: string[]; values: unknown[] } {
  const row: Record<string, unknown> = {
    ...bill,
    subjects: JSON.stringify(bill.subjects ?? []),
    filler: STATE_BILL_FILLER.test(bill.title) ? 1 : 0,
    notable: isNotable(bill) ? 1 : 0,
  };
  const columns: string[] = [...BILL_COLUMNS];
  if ('abstract' in bill) columns.push('abstract');
  return { columns, values: columns.map((c) => row[c] ?? null) };
}

/** Insert or update a bill only when a column differs; RETURNING tells whether it wrote. */
function upsertBill(db: D1Database, bill: StateBillIn): D1PreparedStatement {
  const { columns, values } = billValues(bill);
  const updatable = columns.filter((c) => c !== 'id');
  const sql =
    `insert into state_bills as t (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')}) ` +
    `on conflict (id) do update set ${updatable.map((c) => `${c} = excluded.${c}`).join(', ')} ` +
    `where (${updatable.map((c) => `t.${c}`).join(', ')}) is not (${updatable.map((c) => `excluded.${c}`).join(', ')}) ` +
    'returning id';
  return db.prepare(sql).bind(...values);
}

async function existingKeys(
  db: D1Database,
  sql: (marks: string) => string,
  ids: string[],
  key: (r: Record<string, unknown>) => string,
): Promise<Map<string, string>> {
  const out = new Map<string, string[]>();
  if (ids.length > 0) {
    const { results } = await db
      .prepare(sql(ids.map(() => '?').join(', ')))
      .bind(...ids)
      .all<Record<string, unknown>>();
    for (const r of results) {
      const id = String(r.bill_id);
      out.set(id, [...(out.get(id) ?? []), key(r)]);
    }
  }
  return new Map([...out].map(([id, keys]) => [id, keys.join('\n')]));
}

const sponsorKey = (r: { person_id: unknown; name: unknown; is_primary: unknown }) =>
  `${r.person_id ?? ''}|${r.name}|${Number(Boolean(r.is_primary))}`;
const actionKey = (r: { action_date: unknown; description: unknown }) => `${r.action_date ?? ''}|${r.description}`;
const voteKey = (r: { id: unknown; yes: unknown; no: unknown; other: unknown }) =>
  `${r.id}|${r.yes}|${r.no}|${r.other}`;

/** Multi-row inserts, each within D1's limit on bound values. */
function insertRows(db: D1Database, table: string, columns: string[], rows: unknown[][]): D1PreparedStatement[] {
  const per = Math.max(1, Math.floor(MAX_BINDINGS / columns.length));
  const out: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += per) {
    const chunk = rows.slice(i, i + per);
    const tuple = `(${columns.map(() => '?').join(', ')})`;
    out.push(
      db
        .prepare(`insert into ${table} (${columns.join(', ')}) values ${chunk.map(() => tuple).join(', ')}`)
        .bind(...chunk.flat()),
    );
  }
  return out;
}

/**
 * Write a page of bills. Child rows (sponsors, actions, roll calls) are replaced only
 * when they differ from what is stored, as the Postgres sync did.
 */
export async function ingestBills(db: D1Database, batch: BillBatchItem[]): Promise<IngestResult> {
  let items = batch;
  if (items.length === 0) return { written: 0, previous: {} };
  if (items.length > MAX_BATCH) throw new IngestError(`at most ${MAX_BATCH} bills per batch`);
  const ids = items.map((i) => i.bill.id);
  if (new Set(ids).size !== ids.length) throw new IngestError('a bill appears twice in the batch');

  const marks = ids.map(() => '?').join(', ');
  const { results: prev } = await db
    .prepare(`select id, latest_action_date, latest_action_text, updated_at from state_bills where id in (${marks})`)
    .bind(...ids)
    .all<{ id: string; updated_at: string | null } & Previous>();
  const previous: Record<string, Previous> = {};
  const storedUpdate = new Map<string, string | null>();
  for (const p of prev) {
    previous[p.id] = { latest_action_date: p.latest_action_date, latest_action_text: p.latest_action_text };
    storedUpdate.set(p.id, p.updated_at);
  }
  // A bill older than the stored one is skipped with its detail: the one-time copy from
  // Postgres and the hourly sync can run together, and the copy may have read a bill just
  // before the sync updated it. Open States' updated_at only moves forward.
  items = items.filter((item) => {
    const stored = storedUpdate.get(item.bill.id);
    return !stored || !item.bill.updated_at || Date.parse(item.bill.updated_at) >= Date.parse(stored);
  });

  const withSponsors = items.filter((i) => i.sponsors).map((i) => i.bill.id);
  const withActions = items.filter((i) => i.actions).map((i) => i.bill.id);
  const withVotes = items.filter((i) => i.votes).map((i) => i.bill.id);
  const [sponsors, actions, votes] = await Promise.all([
    existingKeys(
      db,
      (m) =>
        `select bill_id, person_id, name, is_primary from state_bill_sponsors where bill_id in (${m}) order by bill_id, seq`,
      withSponsors,
      (r) => sponsorKey(r as never),
    ),
    existingKeys(
      db,
      (m) =>
        `select bill_id, action_date, description from state_bill_actions where bill_id in (${m}) order by bill_id, seq`,
      withActions,
      (r) => actionKey(r as never),
    ),
    existingKeys(
      db,
      (m) => `select bill_id, id, yes, no, other from state_votes where bill_id in (${m}) order by bill_id, id`,
      withVotes,
      (r) => voteKey(r as never),
    ),
  ]);

  const statements: D1PreparedStatement[] = [];
  const counts: number[] = [];
  let rowCount = 0;
  const add = (s: D1PreparedStatement, rows: number) => {
    statements.push(s);
    counts.push(rows);
  };
  // Bills first (counted from RETURNING), then children, whose foreign keys need them.
  for (const item of items) add(upsertBill(db, item.bill), -1);
  for (const item of items) {
    const id = item.bill.id;
    if (item.sponsors && item.sponsors.map(sponsorKey).join('\n') !== (sponsors.get(id) ?? '')) {
      add(db.prepare('delete from state_bill_sponsors where bill_id = ?').bind(id), 0);
      const rows = item.sponsors.map((s) => [id, s.seq, s.person_id, s.name, s.is_primary ? 1 : 0, s.classification]);
      for (const st of insertRows(db, 'state_bill_sponsors', SPONSOR_COLUMNS, rows)) add(st, 0);
      rowCount += rows.length;
    }
    if (item.actions && item.actions.map(actionKey).join('\n') !== (actions.get(id) ?? '')) {
      add(db.prepare('delete from state_bill_actions where bill_id = ?').bind(id), 0);
      const rows = item.actions.map((a) => [
        id,
        a.seq,
        a.action_date,
        a.description,
        a.chamber,
        JSON.stringify(a.classification ?? []),
      ]);
      for (const st of insertRows(db, 'state_bill_actions', ACTION_COLUMNS, rows)) add(st, 0);
      rowCount += rows.length;
    }
    if (item.votes) {
      const next = item.votes
        .map((v) => v.vote)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(voteKey)
        .join('\n');
      if (next !== (votes.get(id) ?? '')) {
        add(db.prepare('delete from state_votes where bill_id = ?').bind(id), 0);
        const voteRows = item.votes.map(({ vote: v }) => [
          v.id,
          id,
          v.state,
          v.vote_date,
          v.motion,
          v.result,
          v.chamber,
          v.yes,
          v.no,
          v.other,
        ]);
        const positionRows = item.votes.flatMap(({ vote: v, positions }) =>
          positions.map((p) => [v.id, p.seq, p.person_id, p.name, p.option, p.party]),
        );
        for (const st of insertRows(db, 'state_votes', VOTE_COLUMNS, voteRows)) add(st, 0);
        for (const st of insertRows(db, 'state_vote_positions', POSITION_COLUMNS, positionRows)) add(st, 0);
        rowCount += voteRows.length + positionRows.length;
      }
    }
  }

  const results = await db.batch(statements);
  let written = rowCount;
  results.forEach((r, i) => {
    const n = counts[i]!;
    written += n === -1 ? r.results.length : n;
  });
  return { written, previous };
}

/**
 * A state moved to a new session: drop the older sessions' bills (their children go by
 * cascade), except `keep`, the bills people follow, discuss or asked to discuss, which
 * the sync reads from Supabase (CLAUDE.md rule 5).
 */
export async function dropOldSessions(db: D1Database, state: string, session: string, keep: string[]): Promise<number> {
  const { results } = await db
    .prepare(
      'delete from state_bills where state = ? and session <> ? and id not in (select value from json_each(?)) returning id',
    )
    .bind(state, session, JSON.stringify(keep))
    .all();
  return results.length;
}

/** A request the Worker refuses with 400. */
export class IngestError extends Error {}
